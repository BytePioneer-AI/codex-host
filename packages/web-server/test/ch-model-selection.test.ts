import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
  HARNESS_PREFERENCES_PATCH_METHOD,
  clientThreadSnapshotSchema,
  harnessModelSelectionStateSchema,
} from "@codexhost/shared-contracts";
import { ChSessions } from "../src/ch-sessions.ts";
import { WebHarnessPreferences } from "../src/harness-preferences.ts";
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
import { nativeCodex } from "./support/native-codex.ts";

class Streams extends StreamRegistry {
  readonly endpoints = new Map<string, StreamHandler>();
  override register(name: string, handler: StreamHandler): void {
    super.register(name, handler);
    this.endpoints.set(name, handler);
  }
}

async function fixture(
  t: TestContext,
  native = false,
  withPreferences = false,
  contextSelection?: boolean,
) {
  const root = mkdtempSync(join(tmpdir(), "ch-model-selection-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = native ? nativeCodex(new FakeChChannel()) : new FakeChChannel();
  host.inspection.capabilities.configuration.selectContextWindow = contextSelection;
  const source = host.add(native ? "native-source" : "source", root);
  let configuration = harnessModelSelectionStateSchema.parse({
    effectiveModel: { id: "native" },
    effectiveThinkingOptionId: "auto",
  });
  const behavior = {
    rejectModel: false,
    rejectThinking: false,
    modelId: "confirmed-model",
    context: false,
    withdrawContextOnThinking: false,
  };
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/model/select") {
      host.requests.push({ method, params });
      if (behavior.rejectModel) throw new RpcError("model/rejected", "Model rejected");
      if (native && (params.model as { id: string }).id === configuration.effectiveModel?.id)
        throw new RpcError("host/rejected", "Codex settings confirmation timed out");
      configuration = harnessModelSelectionStateSchema.parse({
        ...configuration,
        effectiveModel: { id: behavior.modelId },
        ...(behavior.context
          ? {
              contextWindow: {
                currentValue: params.contextWindowTokens ?? 300000,
                options: [
                  { value: 300000, label: "300K" },
                  { value: 600000, label: "600K" },
                ],
              },
            }
          : {}),
      });
      return structuredClone(configuration) as T;
    }
    if (method === "codexhost/thread/thinking/select") {
      host.requests.push({ method, params });
      if (behavior.rejectThinking) throw new RpcError("thinking/rejected", "Thinking rejected");
      configuration = harnessModelSelectionStateSchema.parse({
        ...configuration,
        effectiveThinkingOptionId: "high",
      });
      if (behavior.withdrawContextOnThinking) {
        delete configuration.contextWindow;
      }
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
    return clientThreadSnapshotSchema.parse({
      ...(await snapshot(...args)),
      configuration: captured,
    });
  };
  const events = new EventHub(root);
  const preferences = withPreferences ? new WebHarnessPreferences(host, events) : undefined;
  t.after(() => preferences?.close());
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    events,
    undefined,
    undefined,
    undefined,
    preferences,
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);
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
  const select = (
    reasoningEffort?: string,
    model = "requested-model",
    contextWindowTokens?: number,
  ) =>
    rpc.dispatch("session/selectModel", {
      args: {
        request: {
          sessionId: source.id,
          provider: native ? "codex" : "fake",
          model,
          ...(contextWindowTokens ? { contextWindowTokens } : {}),
          ...(reasoningEffort ? { reasoningEffort } : {}),
        },
      },
    });
  const selections = () =>
    frames.filter((frame) => frame.type === "projection" && frame.key === "modelSelection");
  return { host, sessions, read, select, selections, behavior, rpc, root, events, frames, sink };
}

it("clears withdrawn context after the native Thinking confirmation", async (t) => {
  const f = await fixture(t);
  f.behavior.context = true;
  f.behavior.withdrawContextOnThinking = true;
  assert.ok((await f.select("high", "requested-model", 600000)).ok);
  assert.deepEqual(f.selections().at(-1)?.value, expectedSelection("confirmed-model", "high"));
});

for (const phase of ["probe", "preferences", "publication"]) {
  it(`does not republish a draft deleted during ${phase}`, async (t) => {
    const f = await fixture(t, false, true);
    f.host.inspection.capabilities.configuration.selectContextWindow = true;
    await f.sessions.catalog.inspect("fake", f.root, true);
    const created = await f.rpc.dispatch("session/create", { args: { cwd: f.root } });
    assert.ok(created.ok);
    const { sessionId } = created.value as { sessionId: string };
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const request = f.host.request.bind(f.host);
    f.host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (
        (phase === "probe" && method === "codexhost/harness/inspect" && params.model) ||
        (phase === "preferences" && method === HARNESS_PREFERENCES_PATCH_METHOD)
      ) {
        entered.resolve();
        await gate.promise;
      }
      return request<T>(method, params);
    };
    const emitted: Array<Record<string, unknown>> = [];
    const sink: StreamSink = {
      ...f.sink,
      id: "draft-lifecycle",
      push(value) {
        const frame = value as Record<string, unknown>;
        emitted.push(frame);
        if (phase === "publication" && frame.event === "api-session/added") {
          void f.rpc.dispatch("session/delete", { args: { sessionId } });
        }
      },
    };
    f.events.handler({}, sink);
    const offset = f.frames.length;
    const selecting = f.rpc.dispatch("session/selectModel", {
      args: { sessionId, provider: "fake", model: "native" },
    });
    try {
      if (phase !== "publication") {
        await entered.promise;
        assert.ok((await f.rpc.dispatch("session/delete", { args: { sessionId } })).ok);
        gate.resolve();
      }
      const result = await selecting;
      assert.equal(result.ok ? undefined : result.error.code, "session/busy");
      const removed = emitted.findIndex((frame) => frame.event === "api-session/removed");
      assert.ok(removed >= 0);
      assert.ok(!emitted.slice(removed + 1).some((frame) => frame.event === "api-session/added"));
      assert.ok(
        !f.frames
          .slice(offset)
          .some((frame) => frame.type === "projection" && frame.sessionId === sessionId),
      );
    } finally {
      gate.resolve();
    }
  });
}

for (const supported of [undefined, false, true]) {
  it(`projects native context selection support (${supported})`, async (t) => {
    const f = await fixture(t, false, false, supported);
    f.behavior.context = true;
    assert.ok((await f.select(undefined, "requested-model", 600000)).ok);
    const value = f.selections().at(-1)?.value as {
      contextWindowSelectionSupported?: boolean;
      contextWindow?: { currentValue: number };
    };
    assert.equal(value.contextWindow?.currentValue, 600000);
    assert.equal(value.contextWindowSelectionSupported, supported === true ? true : undefined);
  });
}

it("publishes only confirmed context options and retains the confirmed window on rejection", async (t) => {
  const f = await fixture(t);
  f.behavior.context = true;
  assert.ok((await f.select(undefined, "requested-model", 600000)).ok);
  assert.equal((await f.host.snapshot("source")).configuration.contextWindow?.currentValue, 600000);
  assert.deepEqual(
    f.host.requests.find(({ method }) => method === "codexhost/thread/model/select")?.params,
    {
      threadId: "source",
      model: { id: "requested-model" },
      contextWindowTokens: 600000,
    },
  );
  const expected = {
    provider: "fake",
    model: "confirmed-model",
    reasoningEffort: "auto",
    contextWindowTokens: 600000,
  };
  assert.deepEqual(f.selections().at(-1)?.value, {
    lastUsed: expected,
    next: expected,
    contextWindow: {
      currentValue: 600000,
      options: [
        { value: 300000, label: "300K" },
        { value: 600000, label: "600K" },
      ],
    },
  });
  const before = f.selections().length;
  f.behavior.rejectModel = true;
  assert.ok(!(await f.select(undefined, "requested-model", 300000)).ok);
  assert.equal(f.selections().length, before);
});

function expectedSelection(model: string, reasoningEffort = "auto", provider = "fake") {
  const selection = { provider, model, reasoningEffort };
  return { lastUsed: selection, next: selection };
}

it("preserves Codex draft permissions and Plan Mode when a Model probe fails", async (t) => {
  const f = await fixture(t, true);
  const request = f.host.request.bind(f.host);
  f.host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "collaborationMode/list") {
      return { data: [{ mode: "plan" }, { mode: "default" }] } as T;
    }
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      if (params.model) {
        return {
          status: "unavailable",
          error: { code: "unavailable", message: "Probe failed", retryable: true },
        } as T;
      }
      return {
        ...f.host.inspection,
        capabilities: {
          ...f.host.inspection.capabilities,
          configuration: {
            ...f.host.inspection.capabilities.configuration,
            selectContextWindow: true,
            selectPermissionMode: true,
          },
        },
      } as T;
    }
    return request<T>(method, params);
  };
  f.sessions.registerCommands(f.rpc);
  await f.sessions.catalog.inspect("fake", f.root, true);
  const created = await f.rpc.dispatch("session/create", { args: { request: { cwd: f.root } } });
  assert.ok(created.ok);
  const { sessionId } = created.value as { sessionId: string };
  const command = (line: string) =>
    f.rpc.dispatch("commands/execute", { args: { agentId: sessionId, line } });
  assert.ok((await command("/permission :danger-full-access")).ok);
  assert.ok((await command("/plan on")).ok);
  const read = () => f.rpc.dispatch("session/projections", { args: { request: { sessionId } } });
  const before = await read();
  const failed = await f.rpc.dispatch("session/selectModel", {
    args: { request: { sessionId, provider: "fake", model: "native" } },
  });
  assert.equal(failed.ok, false);
  assert.deepEqual(await read(), before);
});

for (const withdrawn of ["none", "option", "window", "unavailable", "during-selection"] as const) {
  it(`loads the selected Model context and validates its budget at creation (withdrawn: ${withdrawn})`, async (t) => {
    const f = await fixture(t, false, withdrawn === "during-selection");
    const inspected: string[] = [];
    let withdrawContext = false;
    let holdPreferences = false;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const request = f.host.request.bind(f.host);
    f.host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (holdPreferences && method === HARNESS_PREFERENCES_PATCH_METHOD) {
        entered.resolve();
        await release.promise;
      }
      if (method !== "codexhost/harness/inspect") {
        return request<T>(method, params);
      }
      const model = (params.model as { id: string } | undefined)?.id;
      if (model) {
        inspected.push(model);
      }
      if (model && withdrawContext && withdrawn === "unavailable") {
        return {
          status: "unavailable",
          error: { code: "internalError", message: "Native unavailable", retryable: true },
        } as T;
      }
      return {
        ...f.host.inspection,
        catalog: {
          models: [
            { ref: { id: "native" }, label: "Native" },
            { ref: { id: "other" }, label: "Other" },
          ],
          defaultModel: { id: "native" },
          thinkingOptions: [],
        },
        capabilities: {
          ...f.host.inspection.capabilities,
          configuration: {
            ...f.host.inspection.capabilities.configuration,
            selectContextWindow: true,
          },
        },
        permissionModes: { modes: [{ id: "default", label: "Default" }], defaultModeId: "default" },
        ...(model
          ? {
              configuration: {
                effectiveModel: { id: model },
                effectiveThinkingOptionId: "enabled",
                ...(withdrawContext && withdrawn === "window"
                  ? {}
                  : {
                      contextWindow: {
                        currentValue: 300000,
                        options: (withdrawContext
                          ? [300000]
                          : model === "other"
                            ? [300000, 1000000]
                            : [300000, 600000, 1000000]
                        ).map((value) => ({ value, label: String(value / 1000) + "K" })),
                      },
                    }),
              },
            }
          : {}),
      } as T;
    };
    await f.sessions.catalog.inspect("fake", f.root, true);
    const created = await f.rpc.dispatch("session/create", { args: { request: { cwd: f.root } } });
    assert.ok(created.ok);
    const { sessionId } = created.value as { sessionId: string };
    const select = (model: string, contextWindowTokens?: number) =>
      f.rpc.dispatch("session/selectModel", {
        args: {
          request: {
            sessionId,
            provider: "fake",
            model,
            ...(contextWindowTokens ? { contextWindowTokens } : {}),
          },
        },
      });
    assert.ok((await select("native", 600000)).ok);
    const projection = await f.rpc.dispatch("session/projections", {
      args: { request: { sessionId } },
    });
    assert.ok(projection.ok);
    assert.deepEqual(
      (projection.value as { values: Record<string, unknown> }).values.modelSelection,
      {
        lastUsed: null,
        contextWindowSelectionSupported: true,
        next: {
          sessionId,
          provider: "fake",
          model: "native",
          contextWindowTokens: 600000,
          reasoningEffort: "enabled",
        },
        contextWindow: {
          currentValue: 600000,
          options: [300000, 600000, 1000000].map((value) => ({
            value,
            label: String(value / 1000) + "K",
          })),
        },
      },
    );
    assert.ok((await select("other")).ok);
    assert.ok(!(await select("other", 600000)).ok);
    assert.deepEqual(inspected, ["native", "other"]);
    assert.ok((await select("native", 600000)).ok);
    if (withdrawn !== "none") {
      holdPreferences = withdrawn === "during-selection";
      const selecting = holdPreferences ? select("native", 600000) : undefined;
      if (selecting) {
        await entered.promise;
      }
      withdrawContext = true;
      await f.sessions.catalog.inspect("fake", f.root, true, { id: "native" });
      if (selecting) {
        release.resolve();
        assert.ok((await selecting).ok);
        assert.equal(
          (f.selections().at(-1)?.value as { next?: { contextWindowTokens?: number } })?.next
            ?.contextWindowTokens,
          undefined,
        );
      }
      const refreshed = await f.rpc.dispatch("session/projections", {
        args: { request: { sessionId } },
      });
      assert.ok(refreshed.ok);
      const selection = (
        refreshed.value as {
          values: {
            modelSelection: {
              next: { contextWindowTokens?: number };
              contextWindow?: { currentValue: number };
            };
          };
        }
      ).values.modelSelection;
      if (withdrawn === "unavailable") {
        assert.deepEqual(
          (refreshed.value as { values: Record<string, unknown> }).values.nativePermissions,
          {
            harnessId: "fake",
            catalog: { modes: [{ id: "default", label: "Default" }], defaultModeId: "default" },
            scope: "live",
            selectable: true,
            locked: false,
          },
        );
      }
      assert.equal(
        selection.contextWindow?.currentValue,
        withdrawn === "window" || withdrawn === "unavailable" ? undefined : 300000,
      );
      assert.equal(
        selection.next.contextWindowTokens,
        withdrawn === "unavailable" ? 600000 : undefined,
      );
    }
    assert.ok(
      (
        await f.rpc.dispatch("session/prompt", {
          args: {
            request: {
              sessionId,
              content: [{ type: "text", text: "hello" }],
            },
          },
        })
      ).ok,
    );
    const start = f.host.requests.find(({ method }) => method === "thread/start");
    assert.equal(typeof start?.params.model, "string");
    const { decodeHarnessPluginRoute } = await import("@codexhost/shared-contracts");
    assert.equal(
      decodeHarnessPluginRoute(start!.params.model)?.contextWindowTokens,
      withdrawn === "none" || withdrawn === "unavailable" ? 600000 : undefined,
    );
  });
}

for (const model of ["native", "other"]) {
  it(`projects base configuration only for its confirmed Model (${model})`, async (t) => {
    const f = await fixture(t, false, false, false);
    const request = f.host.request.bind(f.host);
    f.host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "codexhost/harness/inspect") {
        return {
          ...f.host.inspection,
          catalog: {
            models: ["native", "other"].map((id) => ({
              ref: { id },
              label: id,
              supportedThinkingOptionIds: ["high"],
            })),
            defaultModel: { id: "native" },
            thinkingOptions: [{ id: "high", label: "High" }],
          },
          configuration: {
            effectiveModel: { id: "native" },
            effectiveThinkingOptionId: "high",
            contextWindow: { currentValue: 600000, options: [{ value: 600000, label: "600K" }] },
          },
        } as T;
      }
      return request<T>(method, params);
    };
    await f.sessions.catalog.inspect("fake", f.root, true);
    const created = await f.rpc.dispatch("session/create", { args: { cwd: f.root } });
    assert.ok(created.ok);
    const { sessionId } = created.value as { sessionId: string };
    assert.ok(
      (
        await f.rpc.dispatch("session/selectModel", {
          args: { sessionId, provider: "fake", model },
        })
      ).ok,
    );
    const projected = await f.rpc.dispatch("session/projections", { args: { sessionId } });
    assert.ok(projected.ok);
    const selection = (
      projected.value as {
        values: {
          modelSelection: {
            next: { reasoningEffort?: string };
            contextWindow?: { currentValue: number };
          };
        };
      }
    ).values.modelSelection;
    assert.equal(selection.next.reasoningEffort, model === "native" ? "high" : undefined);
    assert.equal(selection.contextWindow?.currentValue, model === "native" ? 600000 : undefined);
    assert.ok(
      (
        await f.rpc.dispatch("session/prompt", {
          args: { sessionId, content: [{ type: "text", text: "hello" }] },
        })
      ).ok,
    );
    const { decodeHarnessPluginRoute } = await import("@codexhost/shared-contracts");
    const start = f.host.requests.find(({ method }) => method === "thread/start");
    assert.equal(decodeHarnessPluginRoute(start?.params.model)?.thinkingOptionId, undefined);
  });
}

for (const scenario of ["valid", "withdrawn", "unavailable"] as const) {
  it(`reconciles scoped draft Thinking without discarding a valid budget (${scenario})`, async (t) => {
    const f = await fixture(t);
    let refreshed = false;
    const request = f.host.request.bind(f.host);
    f.host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method !== "codexhost/harness/inspect") {
        return request<T>(method, params);
      }
      if (refreshed && params.model && scenario === "unavailable") {
        return {
          status: "unavailable",
          error: { code: "internalError", message: "Probe unavailable", retryable: true },
        } as T;
      }
      const ids = refreshed && scenario === "withdrawn" ? ["high"] : ["low", "high"];
      return {
        ...f.host.inspection,
        catalog: {
          models: [{ ref: { id: "native" }, label: "Native", supportedThinkingOptionIds: ids }],
          defaultModel: { id: "native" },
          thinkingOptions: ids.map((id) => ({ id, label: id })),
        },
        capabilities: {
          ...f.host.inspection.capabilities,
          configuration: {
            ...f.host.inspection.capabilities.configuration,
            selectThinkingOption: true,
            selectContextWindow: true,
          },
        },
        ...(params.model
          ? {
              configuration: {
                effectiveModel: { id: "native" },
                effectiveThinkingOptionId: ids[0],
                availableThinkingOptions: ids.map((id) => ({ id, label: id })),
                contextWindow: {
                  currentValue: 300000,
                  options: [300000, 600000].map((value) => ({ value, label: String(value) })),
                },
              },
            }
          : {}),
      } as T;
    };
    await f.sessions.catalog.inspect("fake", f.root, true);
    const created = await f.rpc.dispatch("session/create", { args: { cwd: f.root } });
    assert.ok(created.ok);
    const { sessionId } = created.value as { sessionId: string };
    assert.ok(
      (
        await f.rpc.dispatch("session/selectModel", {
          args: {
            sessionId,
            provider: "fake",
            model: "native",
            reasoningEffort: "low",
            contextWindowTokens: 600000,
          },
        })
      ).ok,
    );
    refreshed = true;
    await f.sessions.catalog.inspect("fake", f.root, true, { id: "native" });
    const projection = await f.rpc.dispatch("session/projections", { args: { sessionId } });
    assert.ok(projection.ok);
    const value = (
      projection.value as {
        values: {
          modelSelection: { next: { reasoningEffort: string; contextWindowTokens: number } };
        };
      }
    ).values.modelSelection;
    assert.equal(value.next.reasoningEffort, scenario === "withdrawn" ? "high" : "low");
    assert.equal(value.next.contextWindowTokens, 600000);
    assert.ok(
      (
        await f.rpc.dispatch("session/prompt", {
          args: { sessionId, content: [{ type: "text", text: "hello" }] },
        })
      ).ok,
    );
    const start = f.host.requests.find(({ method }) => method === "thread/start");
    const { decodeHarnessPluginRoute } = await import("@codexhost/shared-contracts");
    assert.equal(
      decodeHarnessPluginRoute(start?.params.model)?.thinkingOptionId,
      scenario === "withdrawn" ? undefined : "low",
    );
  });
}

for (const scenario of ["known", "unknown", "base-unavailable"] as const) {
  const known = scenario !== "unknown";
  it(`reopens a draft only after a confirmed context creation rejection (${scenario})`, async (t) => {
    const f = await fixture(t);
    let withdrawn = false;
    let starts = 0;
    const request = f.host.request.bind(f.host);
    f.host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "codexhost/harness/inspect") {
        if (withdrawn && !params.model && scenario === "base-unavailable") {
          throw new Error("Base discovery unavailable");
        }
        return {
          ...f.host.inspection,
          capabilities: {
            ...f.host.inspection.capabilities,
            configuration: {
              ...f.host.inspection.capabilities.configuration,
              selectContextWindow: true,
            },
          },
          ...(params.model
            ? {
                configuration: {
                  contextWindow: {
                    currentValue: 300000,
                    options: (withdrawn ? [300000] : [300000, 600000]).map((value) => ({
                      value,
                      label: String(value),
                    })),
                  },
                },
              }
            : {}),
        } as T;
      }
      if (method === "thread/start") {
        starts += 1;
        if (starts === 1) {
          withdrawn = true;
          throw known
            ? new RpcError("host/rejected", "Context window unconfirmed; no Thread created", {
                hostCode: -32098,
              })
            : new RpcError("host/disconnected", "Creation response lost");
        }
      }
      return request<T>(method, params);
    };
    await f.sessions.catalog.inspect("fake", f.root, true);
    const created = await f.rpc.dispatch("session/create", { args: { cwd: f.root } });
    assert.ok(created.ok);
    const { sessionId } = created.value as { sessionId: string };
    const select = (contextWindowTokens: number) =>
      f.rpc.dispatch("session/selectModel", {
        args: { sessionId, provider: "fake", model: "native", contextWindowTokens },
      });
    const send = () =>
      f.rpc.dispatch("session/prompt", {
        args: { sessionId, content: [{ type: "text", text: "hello" }] },
      });
    assert.ok((await select(600000)).ok);
    assert.equal((await send()).ok, false);
    if (known) {
      assert.deepEqual(
        (
          f.selections().at(-1)?.value as {
            contextWindow: { currentValue: number };
            next: { contextWindowTokens?: number };
          }
        ).contextWindow.currentValue,
        300000,
      );
      assert.equal(
        (f.selections().at(-1)?.value as { next: { contextWindowTokens?: number } }).next
          .contextWindowTokens,
        undefined,
      );
    }
    if (scenario === "base-unavailable") {
      assert.ok((await send()).ok);
      assert.equal(starts, 2);
      const { decodeHarnessPluginRoute } = await import("@codexhost/shared-contracts");
      const start = f.host.requests.find(({ method }) => method === "thread/start");
      assert.equal(decodeHarnessPluginRoute(start?.params.model)?.contextWindowTokens, undefined);
      return;
    }
    const changed = await select(300000);
    if (known) {
      assert.ok(changed.ok);
      assert.ok((await send()).ok);
      assert.equal(starts, 2);
      const { decodeHarnessPluginRoute } = await import("@codexhost/shared-contracts");
      const start = f.host.requests.find(({ method }) => method === "thread/start");
      assert.equal(decodeHarnessPluginRoute(start?.params.model)?.contextWindowTokens, 300000);
    } else {
      assert.equal(changed.ok ? undefined : changed.error.code, "session/busy");
      assert.equal((await send()).ok, false);
      assert.equal(starts, 1);
    }
  });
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

for (const native of [true, false]) {
  it(`changes Thinking without resubmitting the unchanged Model (native=${native})`, async (t) => {
    const f = await fixture(t, native, false, true);
    if (!native) {
      f.behavior.context = true;
      f.behavior.modelId = "native";
      assert.ok((await f.select(undefined, "native", 600000)).ok);
    }
    const before = f.host.requests.length;
    assert.ok((await f.select("high", "native")).ok);
    assert.deepEqual(
      f.host.requests.slice(before).map(({ method }) => method),
      ["codexhost/thread/inspect", "codexhost/thread/thinking/select"],
    );
    if (native) {
      assert.deepEqual(f.selections().at(-1)?.value, expectedSelection("native", "high", "codex"));
    } else {
      const value = f.selections().at(-1)?.value as {
        next: { reasoningEffort: string; contextWindowTokens: number };
        contextWindow: { currentValue: number };
      };
      assert.equal(value.next.reasoningEffort, "high");
      assert.equal(value.next.contextWindowTokens, 600000);
      assert.equal(value.contextWindow.currentValue, 600000);
    }
    const confirmed = f.host.requests.length;
    assert.ok((await f.select("high", "native")).ok);
    assert.deepEqual(
      f.host.requests.slice(confirmed).map(({ method }) => method),
      ["codexhost/thread/inspect"],
    );
  });
}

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

it("retains confirmed context across history reads when Harness discovery is unavailable", async (t) => {
  const f = await fixture(t, false, false, true);
  f.behavior.context = true;
  f.sessions.catalog.inspect = async () => {
    throw new Error("Discovery unavailable");
  };
  assert.ok((await f.select("high", "requested-model", 600000)).ok);
  assert.ok((await f.read()).ok);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const value = f.selections().at(-1)?.value as {
    next: { model: string; reasoningEffort: string; contextWindowTokens: number };
    contextWindow: { currentValue: number };
    contextWindowSelectionSupported?: boolean;
  };
  assert.deepEqual(value.next, {
    provider: "fake",
    model: "confirmed-model",
    reasoningEffort: "high",
    contextWindowTokens: 600000,
  });
  assert.equal(value.contextWindow.currentValue, 600000);
  assert.equal(value.contextWindowSelectionSupported, true);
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
