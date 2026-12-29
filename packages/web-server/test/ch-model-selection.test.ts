import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
  decodeHarnessPluginRoute,
  harnessModelRefKey,
  harnessModelSelectionStateSchema,
} from "@codexhost/shared-contracts";
import { ChSessions } from "../src/ch-sessions.ts";
import { DataDir } from "../src/store.ts";
import { Workspaces } from "../src/workspaces.ts";
import {
  EventHub,
  RpcError,
  RpcRegistry,
  StreamRegistry,
  type StreamHandler,
  type StreamSink,
} from "../src/transport.ts";
import { FakeChChannel } from "./support/ch-channel.ts";
import { FakeChHost } from "./support/ch-host.ts";
import { nativeCodex } from "./support/native-codex.ts";

class Streams extends StreamRegistry {
  readonly endpoints = new Map<string, StreamHandler>();
  override register(name: string, handler: StreamHandler): void {
    super.register(name, handler);
    this.endpoints.set(name, handler);
  }
}

async function fixture(t: TestContext, native = false) {
  const root = mkdtempSync(join(tmpdir(), "ch-model-selection-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = native ? nativeCodex(new FakeChChannel()) : new FakeChChannel();
  const source = host.add(native ? "native-source" : "source", root);
  let configuration = harnessModelSelectionStateSchema.parse({
    effectiveModel: { id: "native" },
    effectiveThinkingOptionId: "auto",
  });
  let savedConfiguration = structuredClone(configuration);
  const behavior: {
    rejectModel: boolean;
    rejectThinking: boolean;
    rejectModelSave: boolean;
    modelId: string;
    availableThinkingOptions?: Array<{ id: string; label: string }>;
  } = {
    rejectModel: false,
    rejectThinking: false,
    rejectModelSave: false,
    modelId: "confirmed-model",
  };
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/model/select") {
      host.requests.push({ method, params });
      if (behavior.rejectModel) throw new RpcError("model/rejected", "Model rejected");
      if (native && (params.model as { id: string }).id === configuration.effectiveModel?.id)
        throw new RpcError("host/rejected", "Codex settings confirmation timed out");
      const unchanged = (params.model as { id: string }).id === configuration.effectiveModel?.id;
      configuration = harnessModelSelectionStateSchema.parse({
        ...configuration,
        effectiveModel: unchanged ? configuration.effectiveModel : { id: behavior.modelId },
        ...(behavior.availableThinkingOptions !== undefined
          ? {
              availableThinkingOptions: behavior.availableThinkingOptions,
              effectiveThinkingOptionId: behavior.availableThinkingOptions.some(
                ({ id }) => id === configuration.effectiveThinkingOptionId,
              )
                ? configuration.effectiveThinkingOptionId
                : undefined,
            }
          : {}),
      });
      if (behavior.rejectModelSave) {
        throw new RpcError("model/save-failed", "Model was applied but could not be saved");
      }
      savedConfiguration = structuredClone(configuration);
      return structuredClone(configuration) as T;
    }
    if (method === "codexhost/thread/thinking/select") {
      host.requests.push({ method, params });
      if (behavior.rejectThinking) throw new RpcError("thinking/rejected", "Thinking rejected");
      configuration = harnessModelSelectionStateSchema.parse({
        ...configuration,
        effectiveThinkingOptionId: "high",
      });
      return structuredClone(configuration) as T;
    }
    const result = await request<T>(method, params);
    return method === "codexhost/thread/inspect"
      ? ({ ...result, ...structuredClone(configuration) } as T)
      : result;
  };
  const snapshot = host.snapshot.bind(host);
  host.snapshot = async (...args) => {
    const captured = structuredClone(configuration);
    return { ...(await snapshot(...args)), configuration: captured };
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);
  sessions.registerCommands(rpc);
  const read = () =>
    rpc.dispatch("session/projections", { args: { request: { sessionId: source.id } } });
  assert.ok((await read()).ok);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const frames: Array<Record<string, unknown>> = [];
  const cleanups: Array<() => void> = [];
  const sink: StreamSink = {
    id: "control",
    closed: false,
    push: (value) => frames.push(value as Record<string, unknown>),
    onClose: (cleanup) => cleanups.push(cleanup),
    end: () => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
    fail: (code, message) => {
      throw new Error(`${code}: ${message}`);
    },
  };
  await streams.endpoints.get("session/control")?.({}, sink);
  t.after(() => sink.end());
  const select = (reasoningEffort?: string, model = "requested-model") =>
    rpc.dispatch("session/selectModel", {
      args: {
        request: {
          sessionId: source.id,
          provider: native ? "codex" : "fake",
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        },
      },
    });
  const selections = () =>
    frames.filter((frame) => frame.type === "projection" && frame.key === "modelSelection");
  return { host, sessions, read, select, selections, behavior, saved: () => savedConfiguration };
}

function expectedSelection(model: string, reasoningEffort = "auto", provider = "fake") {
  const selection = { provider, model, reasoningEffort };
  return { lastUsed: selection, next: selection };
}

it(
  "publishes confirmed Model and Thinking without history or Harness discovery",
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    // Neither dependency may turn a confirmed configuration write into a failure.
    f.host.historyError = "History unavailable";
    f.sessions.catalog.inspect = async () => {
      throw new Error("Discovery unavailable");
    };
    const before = f.host.requests.length;
    const snapshots = f.host.snapshots;
    assert.ok((await f.select("high")).ok);
    assert.equal(f.host.snapshots, snapshots);
    assert.deepEqual(
      f.host.requests.slice(before).map(({ method }) => method),
      [
        "codexhost/thread/inspect",
        "codexhost/thread/model/select",
        "codexhost/thread/thinking/select",
      ],
    );
    assert.deepEqual(
      f.selections().map((frame) => frame.value),
      [expectedSelection("confirmed-model"), expectedSelection("confirmed-model", "high")],
    );
  },
);

for (const native of [false, true]) {
  it(`changes ${native ? "native" : "external"} Thinking through its configuration owner`, async (t) => {
    const f = await fixture(t, native);
    const before = f.host.requests.length;
    assert.deepEqual(await f.select("xhigh", "native"), {
      ok: true,
      value: { selected: expectedSelection("native", "high", native ? "codex" : "fake").next },
    });
    assert.deepEqual(
      f.host.requests.slice(before).map(({ method }) => method),
      native
        ? ["codexhost/thread/inspect", "codexhost/thread/thinking/select"]
        : [
            "codexhost/thread/inspect",
            "codexhost/thread/model/select",
            "codexhost/thread/thinking/select",
          ],
    );
    assert.deepEqual(
      f.selections().at(-1)?.value,
      expectedSelection("native", "high", native ? "codex" : "fake"),
    );
    const confirmed = f.host.requests.length;
    assert.ok((await f.select("high", "native")).ok);
    assert.deepEqual(
      f.host.requests.slice(confirmed).map(({ method }) => method),
      native
        ? ["codexhost/thread/inspect"]
        : ["codexhost/thread/inspect", "codexhost/thread/model/select"],
    );
  });
}

it("retries Host persistence when the external Model was applied but could not be saved", async (t) => {
  const f = await fixture(t);
  f.behavior.rejectModelSave = true;
  assert.equal((await f.select()).ok, false);
  assert.equal(f.saved().effectiveModel?.id, "native");
  assert.equal((await f.select(undefined, "confirmed-model")).ok, false);
  assert.equal(f.saved().effectiveModel?.id, "native");
  assert.deepEqual(f.selections(), []);

  f.behavior.rejectModelSave = false;
  assert.ok((await f.select(undefined, "confirmed-model")).ok);
  assert.equal(f.saved().effectiveModel?.id, "confirmed-model");
  assert.deepEqual(f.selections().at(-1)?.value, expectedSelection("confirmed-model"));
});

it("does not submit settings when native Model and Thinking are already selected", async (t) => {
  const f = await fixture(t, true);
  const before = f.host.requests.length;
  assert.ok((await f.select("auto", "native")).ok);
  assert.deepEqual(
    f.host.requests.slice(before).map(({ method }) => method),
    ["codexhost/thread/inspect"],
  );
  assert.deepEqual(f.selections(), []);
});

it("still submits a changed native Model before changing Thinking", async (t) => {
  const f = await fixture(t, true);
  const before = f.host.requests.length;
  assert.ok((await f.select("high")).ok);
  assert.deepEqual(
    f.host.requests.slice(before).map(({ method }) => method),
    [
      "codexhost/thread/inspect",
      "codexhost/thread/model/select",
      "codexhost/thread/thinking/select",
    ],
  );
  assert.deepEqual(
    f.selections().at(-1)?.value,
    expectedSelection("confirmed-model", "high", "codex"),
  );
});

it("does not reapply Thinking already confirmed by the Model switch", async (t) => {
  const f = await fixture(t);
  const before = f.host.requests.length;
  assert.ok((await f.select("auto")).ok);
  assert.deepEqual(
    f.host.requests.slice(before).map(({ method }) => method),
    ["codexhost/thread/inspect", "codexhost/thread/model/select"],
  );
  assert.deepEqual(f.selections().at(-1)?.value, expectedSelection("confirmed-model"));
});

it("does not wait for slow Harness discovery to publish a Model", { timeout: 5000 }, async (t) => {
  const f = await fixture(t);
  const gate = Promise.withResolvers<undefined>();
  t.after(() => gate.resolve(undefined));
  const started = Promise.withResolvers<undefined>();
  const inspect = f.sessions.catalog.inspect.bind(f.sessions.catalog);
  f.sessions.catalog.inspect = async (...args) => {
    started.resolve(undefined);
    await gate.promise;
    return inspect(...args);
  };
  assert.ok((await f.read()).ok);
  await started.promise;
  assert.ok((await f.select()).ok);
  assert.deepEqual(f.selections().at(-1)?.value, expectedSelection("confirmed-model"));
  const count = f.selections().length;
  gate.resolve(undefined);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(f.selections().length, count, "an older controls load cannot restore the old Model");
});

it(
  "a snapshot started before selection cannot overwrite its acknowledgement",
  { timeout: 5000 },
  async (t) => {
    const f = await fixture(t);
    const gate = Promise.withResolvers<undefined>();
    t.after(() => gate.resolve(undefined));
    const started = Promise.withResolvers<undefined>();
    f.host.delaySnapshot = () => {
      started.resolve(undefined);
      return gate.promise;
    };
    const reading = f.read();
    await started.promise;
    assert.ok((await f.select()).ok);
    assert.deepEqual(f.selections().at(-1)?.value, expectedSelection("confirmed-model"));
    const count = f.selections().length;
    gate.resolve(undefined);
    assert.ok((await reading).ok);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(
      f.selections().length,
      count,
      "late history cannot initiate a stale controls load",
    );
    f.host.delaySnapshot = undefined;
    assert.ok((await f.read()).ok);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(f.selections().at(-1)?.value, expectedSelection("confirmed-model"));
  },
);

it("preserves the old Model when native selection is rejected", async (t) => {
  const f = await fixture(t);
  f.behavior.rejectModel = true;
  const result = await f.select();
  assert.equal(result.ok, false);
  assert.deepEqual(f.selections(), []);
});

it("retains the confirmed Model when the subsequent Thinking selection fails", async (t) => {
  const f = await fixture(t);
  f.behavior.rejectThinking = true;
  const result = await f.select("high");
  assert.equal(result.ok, false);
  assert.deepEqual(
    f.selections().map((frame) => frame.value),
    [expectedSelection("confirmed-model")],
  );
});

it("reports rejected explicit Thinking after switching to an incompatible Model", async (t) => {
  const f = await fixture(t);
  f.behavior.modelId = "orchestrator-neon";
  f.behavior.availableThinkingOptions = [];
  f.behavior.rejectThinking = true;
  const before = f.host.requests.length;
  const switched = await f.select("high", "orchestrator-neon");
  assert.equal(switched.ok, false);
  assert.equal(f.host.requests.slice(before).at(-1)?.method, "codexhost/thread/thinking/select");
  assert.deepEqual(f.selections().at(-1)?.value, {
    lastUsed: { provider: "fake", model: "orchestrator-neon" },
    next: { provider: "fake", model: "orchestrator-neon" },
  });

  // Explicit thinking change without switching models still calls thinking/select and surfaces errors.
  const sameModel = await f.select("high", "orchestrator-neon");
  assert.equal(sameModel.ok, false);
});

it("strips unsupported reasoningEffort when selecting a non-thinking Model on a draft and in preferences", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-draft-thinking-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const remembered: Array<Record<string, unknown>> = [];
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect") {
      return {
        status: "ready",
        catalog: {
          models: [
            {
              ref: { id: "gemini-3.1-pro" },
              label: "Gemini 3.1 Pro",
              supportedThinkingOptionIds: ["low", "high"],
            },
            { ref: { id: "orchestrator-neon" }, label: "Orchestrator (Neon)" },
          ],
          defaultModel: { id: "gemini-3.1-pro" },
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
          defaultThinkingOptionId: "high",
        },
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: true,
            selectPermissionMode: false,
            permissionModeScope: "live",
          },
          history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      } as T;
    }
    if (method === "codexhost/harness/preferences/patch") {
      remembered.push(params);
      return { scope: "external", revision: remembered.length, values: { favorites: {} } } as T;
    }
    if (method === "codexhost/harness/preferences/get") {
      return { scope: "external", revision: 0, values: { favorites: {} } } as T;
    }
    return request<T>(method, params);
  };
  const { WebHarnessPreferences } = await import("../src/harness-preferences.ts");
  const events = new EventHub(root);
  const preferences = new WebHarnessPreferences(host, events);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    events,
    undefined,
    undefined,
    undefined,
    preferences,
  );
  t.after(async () => {
    await preferences.close();
    await sessions.close();
  });
  const rpc = new RpcRegistry();
  sessions.register(rpc, new Streams());
  const created = await rpc.dispatch("session/create", { args: { request: { cwd: root } } });
  assert.ok(created.ok);
  const { sessionId } = created.value as { sessionId: string };

  const selected = await rpc.dispatch("session/selectModel", {
    args: {
      request: {
        sessionId,
        provider: "fake",
        model: "orchestrator-neon",
        reasoningEffort: "high",
      },
    },
  });
  assert.ok(selected.ok);

  const projections = await rpc.dispatch("session/projections", {
    args: { request: { sessionId } },
  });
  assert.ok(projections.ok);
  assert.deepEqual(
    (projections.value as { values: { modelSelection: { next: unknown } } }).values.modelSelection
      .next,
    { provider: "fake", model: "orchestrator-neon" },
  );
  const patchOp = (
    remembered.find(
      (p) =>
        Array.isArray(p.operations) &&
        (p.operations[0] as { configuration?: unknown })?.configuration !== undefined,
    )?.operations as Array<{ configuration?: { thinkingOptionId?: string } }>
  )?.[0]?.configuration;
  assert.equal(patchOp?.thinkingOptionId, undefined);
});

it("sends explicit thinkingOptionId: null on Role thread/start when incompatible Role thinking was cleared", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-role-cleared-thinking-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/roles/get") {
      return {
        role: {
          slug: "neon-reviewer",
          name: "Neon Reviewer",
          description: "Checks edge cases",
          avatar: "builtin:reviewer-otter",
          accentColor: "sage",
          harnessId: "fake",
          model: "orchestrator-neon",
          thinkingOptionId: "high",
          instructions: "Inspect carefully.",
          updatedAt: "2026-12-08T00:00:00.000Z",
        },
      } as T;
    }
    if (method === "codexhost/harness/inspect") {
      return {
        status: "ready",
        catalog: {
          models: [
            {
              ref: { id: "gemini-3.1-pro" },
              label: "Gemini 3.1 Pro",
              supportedThinkingOptionIds: ["low", "high"],
            },
            { ref: { id: "orchestrator-neon" }, label: "Orchestrator (Neon)" },
          ],
          defaultModel: { id: "gemini-3.1-pro" },
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
          defaultThinkingOptionId: "high",
        },
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: true,
            selectPermissionMode: false,
            permissionModeScope: "live",
          },
          history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      } as T;
    }
    return request<T>(method, params);
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new Streams());

  const created = await rpc.dispatch("session/create", {
    args: { request: { cwd: root, roleSlug: "neon-reviewer" } },
  });
  assert.ok(created.ok);
  const { sessionId } = created.value as { sessionId: string };

  const sent = await rpc.dispatch("session/prompt", {
    args: { request: { sessionId, content: [{ type: "text", text: "Hello" }] } },
  });
  assert.ok(sent.ok, sent.ok ? undefined : sent.error.message);
  const threadStartCalls = host.requests.filter((entry) => entry.method === "thread/start");
  assert.equal(threadStartCalls.length, 1);
  assert.equal(threadStartCalls[0]?.params.roleSlug, "neon-reviewer");
  assert.equal(threadStartCalls[0]?.params.thinkingOptionId, null);
  assert.deepEqual(decodeHarnessPluginRoute(threadStartCalls[0]?.params.model), {
    harnessId: "fake",
    model: { id: "orchestrator-neon" },
  });
});

it("publishes updated modelSelection projection when /permission clears stale draft reasoningEffort", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-permission-clears-thinking-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      return {
        status: "ready",
        catalog: {
          models: [
            {
              ref: { id: "gemini-3.1-pro" },
              label: "Gemini 3.1 Pro",
              supportedThinkingOptionIds: ["low", "high"],
            },
            { ref: { id: "orchestrator-neon" }, label: "Orchestrator (Neon)" },
          ],
          defaultModel: { id: "gemini-3.1-pro" },
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
          defaultThinkingOptionId: "high",
        },
        permissionModes: {
          defaultModeId: "ask",
          modes: [
            { id: "ask", label: "Ask" },
            { id: "auto", label: "Auto" },
          ],
        },
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: true,
            selectPermissionMode: true,
            permissionModeScope: "live",
          },
          history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      } as T;
    }
    return request<T>(method, params);
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);
  sessions.registerCommands(rpc);

  const sessionId = "draft-permission-stale-thinking";
  await sessions.prepareDraft(
    { sessionId, cwd: root },
    {
      selection: {
        provider: "fake",
        model: "orchestrator-neon",
        reasoningEffort: "high",
      },
    },
  );

  const frames: Array<Record<string, unknown>> = [];
  const cleanups: Array<() => void> = [];
  const sink: StreamSink = {
    id: "control-permission",
    closed: false,
    push: (value) => frames.push(value as Record<string, unknown>),
    onClose: (cleanup) => cleanups.push(cleanup),
    end: () => {
      for (const cleanup of cleanups.splice(0)) cleanup();
    },
    fail: (code, message) => {
      throw new Error(`${code}: ${message}`);
    },
  };
  await streams.endpoints.get("session/control")?.({}, sink);
  t.after(() => sink.end());

  const executed = await rpc.dispatch("commands/execute", {
    args: { agentId: sessionId, line: "/permission auto" },
  });
  assert.ok(executed.ok, executed.ok ? undefined : executed.error.message);

  assert.deepEqual(
    frames.filter((frame) => frame.sessionId === sessionId && frame.key === "permissions"),
    [
      {
        type: "projection",
        sessionId,
        key: "permissions",
        value: { currentValue: "auto" },
        seq: 0,
      },
    ],
  );
  assert.deepEqual(
    frames.filter((frame) => frame.sessionId === sessionId && frame.key === "modelSelection"),
    [
      {
        type: "projection",
        sessionId,
        key: "modelSelection",
        value: {
          lastUsed: null,
          next: { provider: "fake", model: "orchestrator-neon" },
        },
        seq: 0,
      },
    ],
  );
});

it("matches Role fastModel in catalog and does not send thinkingOptionId: null unless explicitly cleared", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-role-fast-thinking-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/roles/get" && params.slug === "fast-codex-role") {
      return {
        role: {
          slug: "fast-codex-role",
          name: "Fast Codex Role",
          description: "Uses fast tier with unsupported thinking",
          avatar: "builtin:reviewer-otter",
          accentColor: "sage",
          harnessId: "fake",
          model: "gpt-5.4~fast",
          thinkingOptionId: "xhigh",
          instructions: "Be fast.",
          updatedAt: "2026-12-08T00:00:00.000Z",
        },
      } as T;
    }
    if (method === "codexhost/roles/get" && params.slug === "codex-role") {
      return {
        role: {
          slug: "codex-role",
          name: "Codex Role",
          description: "Has thinking option",
          avatar: "builtin:reviewer-otter",
          accentColor: "sage",
          harnessId: "fake",
          model: "gpt-5.4",
          thinkingOptionId: "high",
          instructions: "Think.",
          updatedAt: "2026-12-08T00:00:00.000Z",
        },
      } as T;
    }
    if (method === "codexhost/harness/inspect") {
      return {
        status: "ready",
        catalog: {
          models: [
            {
              ref: { id: "gpt-5.4" },
              label: "GPT-5.4",
              fastModel: { id: "gpt-5.4", serviceTier: "priority" },
              supportedThinkingOptionIds: ["low", "high"],
            },
          ],
          defaultModel: { id: "gpt-5.4" },
          thinkingOptions: [
            { id: "low", label: "Low" },
            { id: "high", label: "High" },
          ],
          defaultThinkingOptionId: "high",
        },
        capabilities: {
          configuration: {
            selectModel: true,
            selectThinkingOption: true,
            selectPermissionMode: false,
            permissionModeScope: "live",
          },
          history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
        },
      } as T;
    }
    return request<T>(method, params);
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new Streams());

  // 1. Role referencing fastModel matches candidate.fastModel and validates supported efforts.
  const fastCreated = await rpc.dispatch("session/create", {
    args: { request: { cwd: root, roleSlug: "fast-codex-role" } },
  });
  assert.ok(fastCreated.ok);
  const fastId = (fastCreated.value as { sessionId: string }).sessionId;
  const fastProj = await rpc.dispatch("session/projections", { args: { sessionId: fastId } });
  assert.ok(fastProj.ok);
  assert.deepEqual(
    (
      (fastProj.value as { values: Record<string, unknown> }).values.modelSelection as {
        next: unknown;
      }
    ).next,
    {
      provider: "fake",
      model: harnessModelRefKey({ id: "gpt-5.4", serviceTier: "priority" }),
      reasoningEffort: "xhigh",
    },
  );

  // 2. Binding a Role onto a plain draft without reasoningEffort must NOT send thinkingOptionId: null.
  const plainCreated = await rpc.dispatch("session/create", {
    args: { request: { cwd: root } },
  });
  assert.ok(plainCreated.ok);
  const plainId = (plainCreated.value as { sessionId: string }).sessionId;
  const bound = await rpc.dispatch("session/selectModel", {
    args: {
      request: { sessionId: plainId, provider: "fake", model: "gpt-5.4", roleSlug: "codex-role" },
    },
  });
  assert.ok(bound.ok);
  const sent = await rpc.dispatch("session/prompt", {
    args: { request: { sessionId: plainId, content: [{ type: "text", text: "Hello" }] } },
  });
  assert.ok(sent.ok, sent.ok ? undefined : sent.error.message);
  const start = host.requests.find((entry) => entry.method === "thread/start");
  assert.equal(start?.params.roleSlug, "codex-role");
  assert.equal(Object.hasOwn(start?.params ?? {}, "thinkingOptionId"), false);
});

it("does not wipe confirmed ownerConfigurations when a subsequent snapshot carries an empty configuration", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-owner-config-empty-snapshot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChChannel();
  host.add("codex-thread", root);
  let snapshotConfiguration: Record<string, unknown> = {
    effectiveModel: { id: "gpt-5.4" },
    effectiveThinkingOptionId: "high",
    effectivePermissionModeId: ":workspace",
  };
  const origSnapshot = host.realtime.snapshot.bind(host.realtime);
  host.realtime.snapshot = async (threadId, options) => {
    const snap = await origSnapshot(threadId, options);
    return {
      ...snap,
      configuration: snapshotConfiguration,
    };
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new Streams());

  const first = await rpc.dispatch("session/projections", {
    args: { sessionId: "codex-thread" },
  });
  assert.ok(first.ok);
  assert.deepEqual(
    (
      (first.value as { values: Record<string, unknown> }).values.modelSelection as {
        next: unknown;
      }
    ).next,
    { provider: "fake", model: "gpt-5.4", reasoningEffort: "high" },
  );

  // Subsequent empty snapshot (e.g., unloaded readOnly snapshot) must not wipe confirmed config.
  snapshotConfiguration = {};
  const second = await rpc.dispatch("session/projections", {
    args: { sessionId: "codex-thread" },
  });
  assert.ok(second.ok);
  assert.deepEqual(
    (
      (second.value as { values: Record<string, unknown> }).values.modelSelection as {
        next: unknown;
      }
    ).next,
    { provider: "fake", model: "gpt-5.4", reasoningEffort: "high" },
  );
});

it("switches draft Harness using warmed cache, skips redundant RPCs, caches Codex plan mode, and calibrates cwd in background", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-draft-fast-switch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChChannel());
  const cwdInspectGate = Promise.withResolvers<unknown>();
  let planModeCalls = 0;
  let normalizeCalls = 0;
  let prefGetCalls = 0;
  const fakeReady = (modes: Array<{ id: string; label: string }>, defaultModeId: string) => ({
    status: "ready",
    catalog: {
      models: [
        {
          ref: { id: "claude-sonnet" },
          label: "Claude Sonnet",
          supportedThinkingOptionIds: ["low", "high"],
        },
      ],
      defaultModel: { id: "claude-sonnet" },
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
      defaultThinkingOptionId: "high",
    },
    permissionModes: { modes, defaultModeId },
    capabilities: {
      configuration: {
        selectModel: true,
        selectThinkingOption: true,
        selectPermissionMode: true,
        permissionModeScope: "live",
      },
      history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
    },
  });
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "collaborationMode/list") {
      planModeCalls += 1;
      return { data: [{ mode: "default" }, { mode: "plan" }] } as T;
    }
    if (method === "codexhost/harness/selection/normalize") {
      normalizeCalls += 1;
      return { model: params.model, thinkingOptionId: params.thinkingOptionId } as T;
    }
    if (method === "codexhost/harness/preferences/get") {
      prefGetCalls += 1;
      return { scope: "external", revision: 1, values: { favorites: {} } } as T;
    }
    if (method === "codexhost/harness/preferences/patch") {
      return { scope: "external", revision: 2, values: { favorites: {} } } as T;
    }
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      if (params.cwd === root) return cwdInspectGate.promise as Promise<T>;
      return fakeReady([{ id: "default", label: "Default" }], "default") as T;
    }
    return request<T>(method, params);
  };

  const { WebHarnessPreferences } = await import("../src/harness-preferences.ts");
  const events = new EventHub(root);
  const preferences = new WebHarnessPreferences(host, events);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    events,
    undefined,
    undefined,
    undefined,
    preferences,
  );
  t.after(async () => {
    await preferences.close();
    await sessions.close();
  });
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);

  // Pre-warm global catalog (cwd = undefined), matching normal Web UI startup.
  await sessions.catalog.models();
  const created = await rpc.dispatch("session/create", { args: { request: { cwd: root } } });
  assert.ok(created.ok);
  const { sessionId } = created.value as { sessionId: string };

  // Attach two control sinks to verify draftSummary is built once and shared.
  const framesA: Array<Record<string, unknown>> = [];
  const framesB: Array<Record<string, unknown>> = [];
  for (const [id, frames] of [
    ["c1", framesA],
    ["c2", framesB],
  ] as const) {
    const cleanups: Array<() => void> = [];
    const sink: StreamSink = {
      id,
      closed: false,
      push: (value) => frames.push(value as Record<string, unknown>),
      onClose: (fn) => cleanups.push(fn),
      end: () => {
        for (const fn of cleanups.splice(0)) fn();
      },
      fail: () => {},
    };
    await streams.endpoints.get("session/control")?.({}, sink);
    t.after(() => sink.end());
  }

  // Switch to fake with a catalog-supported thinking option while cwd inspection is still blocked.
  const switchedToFake = await rpc.dispatch("session/selectModel", {
    args: {
      request: {
        sessionId,
        provider: "fake",
        model: "claude-sonnet",
        reasoningEffort: "high",
      },
    },
  });
  assert.ok(switchedToFake.ok);
  assert.equal(normalizeCalls, 0, "matching ready catalog selection should skip normalize RPC");
  assert.equal(prefGetCalls, 1, "preferences should be cached after initial read");
  assert.deepEqual(framesA.filter((f) => f.key === "permissions").at(-1)?.value, {
    currentValue: "default",
  });
  assert.deepEqual(framesB.filter((f) => f.key === "permissions").at(-1)?.value, {
    currentValue: "default",
  });

  // When background cwd inspection resolves with a different project permission mode, push an update.
  cwdInspectGate.resolve(
    fakeReady(
      [
        { id: "default", label: "Default" },
        { id: "strict", label: "Strict" },
      ],
      "strict",
    ),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(framesA.filter((f) => f.key === "permissions").at(-1)?.value, {
    currentValue: "strict",
  });

  // Switch back to codex twice across multiple sinks: supportsCodexPlanMode() should be called once.
  assert.ok(
    (
      await rpc.dispatch("session/selectModel", {
        args: { request: { sessionId, provider: "codex", model: "gpt-5.4" } },
      })
    ).ok,
  );
  assert.ok(
    (
      await rpc.dispatch("session/selectModel", {
        args: { request: { sessionId, provider: "fake", model: "claude-sonnet" } },
      })
    ).ok,
  );
  assert.ok(
    (
      await rpc.dispatch("session/selectModel", {
        args: { request: { sessionId, provider: "codex", model: "gpt-5.4" } },
      })
    ).ok,
  );
  assert.equal(
    planModeCalls,
    1,
    "collaborationMode/list should be cached within the same hostEpoch",
  );
});

it("does not persist provisional warmed permissions, survives model changes during calibration, and waits before first send", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-draft-calibration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChChannel());
  const cwdInspectGate = Promise.withResolvers<unknown>();
  const startCalls: Array<Record<string, unknown>> = [];
  let prefRevision = 1;
  const prefValues: {
    favorites: Record<string, string[]>;
    newThread?: { lastHarness?: string; byHarness: Record<string, Record<string, unknown>> };
  } = { favorites: {}, newThread: { byHarness: {} } };
  const fakeReady = (modes: Array<{ id: string; label: string }>, defaultModeId: string) => ({
    status: "ready",
    catalog: {
      models: [
        {
          ref: { id: "claude-sonnet" },
          label: "Claude Sonnet",
          supportedThinkingOptionIds: ["low", "high"],
        },
        {
          ref: { id: "claude-opus" },
          label: "Claude Opus",
          supportedThinkingOptionIds: ["low", "high"],
        },
      ],
      defaultModel: { id: "claude-sonnet" },
      thinkingOptions: [
        { id: "low", label: "Low" },
        { id: "high", label: "High" },
      ],
      defaultThinkingOptionId: "high",
    },
    permissionModes: { modes, defaultModeId },
    capabilities: {
      configuration: {
        selectModel: true,
        selectThinkingOption: true,
        selectPermissionMode: true,
        permissionModeScope: "live",
      },
      history: { fork: false, forkAcrossCwd: false, rollbackLastTurn: false },
    },
  });
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/preferences/get") {
      return {
        scope: "external",
        revision: prefRevision,
        values: structuredClone(prefValues),
      } as T;
    }
    if (method === "codexhost/harness/preferences/patch") {
      const ops = (params.operations ?? []) as Array<{
        kind: string;
        harnessId?: string;
        lastHarness?: string;
        configuration?: Record<string, unknown>;
      }>;
      for (const op of ops) {
        if (op.kind === "newThread" && op.harnessId) {
          prefValues.newThread ??= { byHarness: {} };
          if (op.lastHarness) prefValues.newThread.lastHarness = op.lastHarness;
          prefValues.newThread.byHarness[op.harnessId] = op.configuration ?? {};
        }
      }
      prefRevision += 1;
      return {
        scope: "external",
        revision: prefRevision,
        values: structuredClone(prefValues),
      } as T;
    }
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      if (params.cwd === root) return cwdInspectGate.promise as Promise<T>;
      return fakeReady([{ id: "default", label: "Default" }], "default") as T;
    }
    if (method === "thread/start") {
      startCalls.push(params);
    }
    return request<T>(method, params);
  };

  const { WebHarnessPreferences } = await import("../src/harness-preferences.ts");
  const events = new EventHub(root);
  const preferences = new WebHarnessPreferences(host, events);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    events,
    undefined,
    undefined,
    undefined,
    preferences,
  );
  t.after(async () => {
    await preferences.close();
    await sessions.close();
  });
  const rpc = new RpcRegistry();
  sessions.register(rpc, new Streams());

  await sessions.catalog.models();
  const created = await rpc.dispatch("session/create", { args: { request: { cwd: root } } });
  assert.ok(created.ok);
  const { sessionId } = created.value as { sessionId: string };

  // Switch Harness while cwd inspection is still blocked.
  assert.ok(
    (
      await rpc.dispatch("session/selectModel", {
        args: { request: { sessionId, provider: "fake", model: "claude-sonnet" } },
      })
    ).ok,
  );
  assert.equal(
    prefValues.newThread?.byHarness.fake?.permissionModeId,
    undefined,
    "provisional warmed permission must not be persisted before cwd calibration",
  );

  // Switch Model on the same Harness while cwd calibration is still in flight.
  assert.ok(
    (
      await rpc.dispatch("session/selectModel", {
        args: {
          request: {
            sessionId,
            provider: "fake",
            model: "claude-opus",
            reasoningEffort: "high",
          },
        },
      })
    ).ok,
  );
  assert.equal(
    prefValues.newThread?.byHarness.fake?.permissionModeId,
    undefined,
    "same-Harness model switch during pending calibration must not persist provisional permission",
  );

  // First send must wait for cwd calibration so thread/start carries the calibrated permission mode.
  const promptPromise = rpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId,
        content: [{ type: "text", text: "hi" }],
      },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(startCalls.length, 0, "thread/start must wait for pending cwd calibration");

  cwdInspectGate.resolve(
    fakeReady(
      [
        { id: "default", label: "Default" },
        { id: "strict", label: "Strict" },
      ],
      "strict",
    ),
  );
  const promptResult = await promptPromise;
  assert.ok(promptResult.ok);
  assert.equal(startCalls.length, 1);
  const route = String(startCalls[0]?.model ?? "");
  const payload = JSON.parse(
    Buffer.from(route.replace("codexhost/plugin-v1@", ""), "hex").toString("utf8"),
  ) as {
    harnessId: string;
    model: { id: string };
    thinkingOptionId?: string;
    permissionModeId?: string;
  };
  assert.deepEqual(payload, {
    harnessId: "fake",
    model: { id: "claude-opus" },
    thinkingOptionId: "high",
    permissionModeId: "strict",
  });
});

it("projects explicit modelSelectionError fallback when loadControls owner() fails on an unconfirmed thread and clears it on session/modelCatalog retry", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-owner-load-error-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChHost());
  const source = host.add("native-broken", root);
  let inspectFails = true;
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/inspect") {
      if (inspectFails) {
        throw new RpcError("host/rejected", "Official Codex thread inspect failed");
      }
      const result = await request<T>(method, params);
      return {
        ...result,
        effectiveModel: { id: "gpt-5.4" },
        effectiveThinkingOptionId: "high",
      } as T;
    }
    return request<T>(method, params);
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);

  const initial = await rpc.dispatch("session/projections", {
    args: { request: { sessionId: source.id } },
  });
  assert.ok(initial.ok);
  await new Promise((resolve) => setTimeout(resolve, 25));

  const afterFailure = await rpc.dispatch("session/projections", {
    args: { request: { sessionId: source.id } },
  });
  assert.ok(afterFailure.ok);
  const values = (afterFailure.value as { values: Record<string, unknown> }).values;
  assert.deepEqual(values.modelSelection, { lastUsed: null, next: null });
  assert.deepEqual(values.modelSelectionError, {
    harnessId: "codex",
    message: "Official Codex thread inspect failed",
  });

  // Once the Host recovers, retrying via session/modelCatalog clears the error
  // projection and publishes the recovered owner configuration.
  inspectFails = false;
  const retried = await rpc.dispatch("session/modelCatalog", {
    args: { request: { sessionId: source.id, refresh: true } },
  });
  assert.ok(retried.ok);

  const afterRetry = await rpc.dispatch("session/projections", {
    args: { request: { sessionId: source.id } },
  });
  assert.ok(afterRetry.ok);
  const recovered = (afterRetry.value as { values: Record<string, unknown> }).values;
  assert.equal(recovered.modelSelectionError, null);
  assert.deepEqual(recovered.modelSelection, {
    lastUsed: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
    next: { provider: "codex", model: "gpt-5.4", reasoningEffort: "high" },
  });
});
