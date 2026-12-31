import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { DataDir } from "../src/store.ts";
import { Workspaces } from "../src/workspaces.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { ChSessions } from "../src/ch-sessions.ts";
import { ChThreadView } from "../src/ch-thread-view.ts";
import { FakeChChannel } from "./support/ch-channel.ts";
import { FakeChHost } from "./support/ch-host.ts";
import { nativeCodex } from "./support/native-codex.ts";

it("hides standalone browser completions during streaming and replay", () => {
  const row = new FakeChHost().add("native-browser", "/demo");
  const turn = row.turns[0]!;
  const marker = '::browser-complete{title="Checked browser host availability"}';
  const item = { id: "check", type: "agentMessage", phase: "commentary", text: "" };
  turn.items = [item];
  turn.status = "inProgress";
  const view = new ChThreadView(structuredClone(row), "codex", () => {});
  view.update(structuredClone(row));
  assert.equal(
    view.applyItemDelta({
      type: "item-delta",
      cursor: { epoch: "demo", sequence: 1 },
      threadId: row.id,
      turnId: turn.id,
      itemId: item.id,
      kind: "text",
      offset: 0,
      delta: ":",
    }),
    false,
  );
  for (const text of [":", marker.slice(0, -3), marker]) {
    item.text = text;
    view.update(structuredClone(row));
    assert.equal(view.log.activeAttempt?.stream.length ?? 0, 0);
  }
  turn.items.push({ id: "answer", type: "agentMessage", phase: "final_answer", text: "Done." });
  view.update(structuredClone(row));
  turn.status = "completed";
  view.update(structuredClone(row));
  const reopened = new ChThreadView(structuredClone(row), "codex", () => {});
  reopened.update(structuredClone(row));
  for (const result of [view, reopened]) {
    const messages = JSON.stringify(
      result.log.events.filter((e) => e.type === "assistant/message"),
    );
    assert.doesNotMatch(messages, /Checked browser host availability/);
    assert.match(messages, /Done\./);
    assert.doesNotMatch(messages, /browser-complete/);
    assert.equal(result.thread.turns[0]?.items[0]?.text, marker);
  }
});

it("resumes the latest interrupted Turn with replayable native text or external Harness text", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-codex-resume-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChHost());
  const thread = host.add("native-interrupted", root);
  thread.modelProvider = "openai";
  const turn = thread.turns[0]!;
  turn.status = "interrupted";
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const resume = (sessionId: string, turnId: string) =>
    rpc.dispatch("codexhost/resumeInterruptedTurn", { args: { sessionId, turnId } });

  assert.equal((await resume(thread.id, "older-turn")).ok, false);
  const result = await resume(thread.id, turn.id);
  assert.ok(result.ok, result.ok ? undefined : result.error.message);
  assert.equal((await resume(thread.id, turn.id)).ok, false);
  const external = host.add("external-interrupted", root);
  external.turns[0]!.status = "interrupted";
  const externalResult = await resume(external.id, external.turns[0]!.id);
  assert.ok(externalResult.ok, externalResult.ok ? undefined : externalResult.error.message);
  assert.equal((await resume(external.id, external.turns[0]!.id)).ok, false);
  const readOnly = host.add("external-read-only", root);
  readOnly.canAcceptDirectInput = false;
  readOnly.turns[0]!.status = "interrupted";
  assert.equal((await resume(readOnly.id, readOnly.turns[0]!.id)).ok, false);
  const instruction =
    "The user selected Resume for the interrupted task. Continue the unfinished request in this conversation from its last confirmed progress, checking pending operations before retrying them.";
  assert.deepEqual(
    host.requests.filter((entry) => entry.method === "turn/start").map((r) => r.params),
    [
      {
        threadId: thread.id,
        turnTrigger: "resume_interrupted_task",
        input: [
          {
            type: "text",
            text: instruction,
            text_elements: [
              {
                byteRange: { start: 0, end: Buffer.byteLength(instruction) },
                placeholder: "codexhost:resume-interrupted-task",
              },
            ],
          },
        ],
      },
      {
        threadId: external.id,
        turnTrigger: "resume_interrupted_task",
        input: [
          {
            type: "text",
            text: `[CodexHost Resume] ${instruction}`,
            text_elements: [],
          },
        ],
      },
    ],
  );
});

it("lists native and external Threads and continues native history with its original identity", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-native-codex-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChHost());
  host.add("native-existing", root).modelProvider = "openai";
  host.add("native-other-provider", root).modelProvider = "custom-provider";
  host.add("external-existing", root);
  host.add("native-archived", root).modelProvider = "openai";
  host.archivedIds.add("native-archived");
  const workspaces = new Workspaces(new DataDir(root), root);
  const sessions = new ChSessions(host, workspaces, new EventHub(root));
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  async function call<T>(method: string, request = {}) {
    const result = await rpc.dispatch(method, { args: { request } });
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    return result.value as T;
  }
  const list = await call<{
    items: Array<{ sessionId: string; projections: { values: Record<string, unknown> } }>;
  }>("session/list", { includeArchived: true });
  assert.deepEqual(list.items.map((r) => r.sessionId).sort(), [
    "external-existing",
    "native-archived",
    "native-existing",
    "native-other-provider",
  ]);
  assert.deepEqual(
    list.items.find((r) => r.sessionId === "native-existing")?.projections.values.harnessIdentity,
    { id: "codex", name: "Codex" },
  );
  assert.ok(workspaces.archivedSessionIds().includes("native-archived"));
  assert.ok(
    host.requests
      .filter((r) => r.method === "codexhost/thread/catalog/read")
      .every((r) => r.params.modelProviders === undefined),
  );
  const projections = await call<{ values: Record<string, unknown> }>("session/projections", {
    sessionId: "native-existing",
  });
  assert.deepEqual(projections.values.threadReference, { hostId: "local" });
  await call("session/prompt", {
    sessionId: "native-existing",
    requestId: "native-followup",
    content: [{ type: "text", text: "continue here" }],
    composerSuggestions: true,
  });
  const starts = host.requests.filter((r) => r.method === "turn/start");
  assert.equal(starts.length, 1);
  assert.equal(starts[0]?.params.threadId, "native-existing");
  assert.equal(starts[0]?.params.model, undefined);
  assert.equal(starts[0]?.params.approvalPolicy, undefined);
  assert.equal(starts[0]?.params.composerSuggestions, undefined);
  assert.equal(host.threads.get("native-existing")?.turns.length, 2);
  assert.equal(
    host.requests.some(
      (r) => r.method === "thread/start" || r.method.includes("session-import/import"),
    ),
    false,
  );
  await call("session/rename", { sessionId: "native-existing", title: "same native chat" });
  assert.equal(host.threads.get("native-existing")?.name, "same native chat");

  const catalog = await call<{ groups: Array<{ id: string; name: string }> }>(
    "session/modelCatalog",
  );
  assert.deepEqual(
    catalog.groups.map((group) => group.id),
    ["codex", "fake"],
  );
  assert.equal(catalog.groups[0]?.name, "Codex");
  host.inspection.catalog.models.push({ ref: { id: "new" }, label: "New model" });
  const refreshed = await call<{ groups: Array<{ id: string; models: Array<{ id: string }> }> }>(
    "session/modelCatalog",
    { refresh: true },
  );
  assert.ok(
    refreshed.groups.find((group) => group.id === "fake")?.models.some(({ id }) => id === "new"),
  );
  assert.deepEqual(
    host.requests
      .filter((r) => r.method === "codexhost/harness/inspect" && r.params.refresh === true)
      .map((r) => r.params)
      .sort((left, right) => String(left.harnessId).localeCompare(String(right.harnessId))),
    [
      { harnessId: "codex", refresh: true },
      { harnessId: "fake", refresh: true },
    ],
  );
  for (const cwd of [root, undefined]) {
    const draft = await call<{ sessionId: string }>("session/create", cwd ? { cwd } : {});
    const draftProjections = await call<{
      values: { permissions: { currentValue: string } };
    }>("session/projections", { sessionId: draft.sessionId });
    assert.deepEqual(draftProjections.values.permissions, { currentValue: ":danger-full-access" });
    await call("session/prompt", {
      sessionId: draft.sessionId,
      content: [{ type: "text", text: "First official message" }],
    });
    const start = host.requests.filter((entry) => entry.method === "thread/start").at(-1);
    assert.deepEqual(start?.params.model, { id: "gpt-5.4" });
    assert.equal(start?.params.permissions, ":danger-full-access");
    assert.equal(start?.params.cwd, cwd);
    assert.deepEqual(
      start?.params.projectlessWorkspace,
      cwd ? undefined : { prompt: "First official message" },
    );
    const created = [...host.threads.values()].at(-1);
    assert.ok(created);
    assert.ok(created.id.startsWith("native-created-"));
    assert.equal(created.modelProvider, "openai");
    assert.equal(
      host.requests.filter((entry) => entry.method === "turn/start").at(-1)?.params.threadId,
      created.id,
    );
  }
});

it("omits unavailable Codex, exposes inspection errors and restores its entry after recovery", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-native-unavailable-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  assert.deepEqual(
    (await sessions.catalog.models()).groups.map((group) => group.id),
    ["fake"],
  );
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "codex")
      return {
        status: "error",
        error: { code: "unavailable", message: "official catalog failed", retryable: false },
      } as T;
    return request<T>(method, params);
  };
  const failed = await sessions.catalog.models();
  assert.deepEqual(failed.failures, [
    { id: "codex", name: "Codex", message: "official catalog failed" },
  ]);
  nativeCodex(host);
  assert.deepEqual(
    (await sessions.catalog.models()).groups.map((group) => group.id),
    ["codex", "fake"],
  );
});

it("applies the requested draft Plan Mode before any input and restores the Host's confirmed mode", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-codex-plan-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChChannel());
  const modes = new Map<string, "plan" | "default">();
  const native = host.request.bind(host);
  let rejectMode = false;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "collaborationMode/list")
      return { data: [{ mode: "plan" }, { mode: "default" }] } as T;
    if (method === "experimentalFeature/list")
      return { data: [{ name: "goals", enabled: true }] } as T;
    if (method === "codexhost/thread/collaboration-mode/select") {
      host.requests.push({ method, params });
      if (rejectMode) throw new Error("Fixture: settings rejected");
      modes.set(String(params.threadId), params.mode as "plan" | "default");
      return { mode: params.mode } as T;
    }
    return native<T>(method, params);
  };
  const snapshot = host.snapshot.bind(host);
  host.snapshot = async (id, options) => {
    const next = await snapshot(id, options);
    const mode = modes.get(id);
    if (mode) next.configuration.codexCollaborationMode = mode;
    return next;
  };
  const events = new EventHub(root);
  const sessions = new ChSessions(host, new Workspaces(new DataDir(root), root), events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  sessions.registerCommands(rpc);
  const call = (method: string, request: object) => rpc.dispatch(method, { args: { request } });
  const command = (id: string, line: string) =>
    rpc.dispatch("commands/execute", { args: { agentId: id, line } });
  const created = await call("session/create", { cwd: root });
  assert.ok(created.ok);
  const { sessionId } = created.value as { sessionId: string };
  const catalog = await rpc.dispatch("commands/list", { args: { agentId: sessionId } });
  assert.ok(catalog.ok);
  assert.deepEqual(
    (catalog.value as { name: string }[]).map(({ name }) => name),
    ["permission", "plan", "goal"],
  );
  assert.equal(
    (catalog.value as Array<{ name: string; input?: unknown }>).find(({ name }) => name === "plan")
      ?.input,
    undefined,
  );
  assert.match(JSON.stringify(await command(sessionId, "/plan bad")), /session\/plan-argument/);
  assert.ok((await command(sessionId, "/plan")).ok);
  assert.equal(host.threads.size, 0);
  const prompt = { sessionId, content: [{ type: "text", text: "Plan a demo" }] };
  rejectMode = true;
  assert.equal((await call("session/prompt", prompt)).ok, false);
  assert.equal(
    host.requests.some(({ method }) => method === "turn/start"),
    false,
  );
  rejectMode = false;
  assert.ok((await call("session/prompt", prompt)).ok);
  const threadId = [...host.threads.keys()][0];
  assert.ok(threadId);
  assert.equal(modes.get(threadId), "plan");
  assert.deepEqual(
    host.requests.filter(({ method }) => method === "turn/start").map(({ params }) => params.input),
    [[{ type: "text", text: "Plan a demo", text_elements: [] }]],
  );
  const projections = async () => {
    const response = await call("session/projections", { sessionId: threadId });
    assert.ok(response.ok);
    return (response.value as { values: Record<string, unknown> }).values;
  };
  assert.equal((await projections()).codexPlanMode, true);
  modes.delete(threadId);
  host.changed(threadId, "thread/settings/update");
  assert.equal((await projections()).codexPlanMode, null);
  const list = () => rpc.dispatch("commands/list", { args: { agentId: threadId } });
  const unavailable = await list();
  assert.ok(unavailable.ok);
  assert.deepEqual(
    (unavailable.value as { name: string }[]).map(({ name }) => name),
    ["permission"],
  );
  const changes: unknown[] = [];
  await events.handler(
    {},
    {
      id: "commands",
      closed: false,
      push(value) {
        if ((value as { event?: string }).event === "commands/change") changes.push(value);
      },
      onClose: (close) => t.after(close),
      end() {},
      fail() {},
    },
  );
  modes.set(threadId, "plan");
  host.changed(threadId, "thread/settings/updated");
  assert.equal((await projections()).codexPlanMode, true);
  assert.deepEqual(changes, [{ type: "emit", event: "commands/change", args: [threadId] }]);
  const restored = await list();
  assert.ok(restored.ok);
  assert.deepEqual(
    (restored.value as { name: string }[]).map(({ name }) => name),
    ["permission", "plan"],
  );
  assert.ok((await command(threadId, "/plan off")).ok);
  assert.equal((await projections()).codexPlanMode, false);
  assert.ok((await command(threadId, "/plan")).ok);
  assert.equal((await projections()).codexPlanMode, true);
  assert.equal(changes.length, 1, "changing an available mode does not invalidate the catalog");
  assert.equal(host.requests.filter(({ method }) => method === "turn/start").length, 1);

  // Starting a default-mode Codex Thread (without toggling /plan on the draft) keeps /plan available.
  const defaultDraft = await call("session/create", { cwd: root });
  assert.ok(defaultDraft.ok);
  const defaultDraftId = (defaultDraft.value as { sessionId: string }).sessionId;
  assert.ok(
    (
      await call("session/prompt", {
        sessionId: defaultDraftId,
        content: [{ type: "text", text: "Hello default thread" }],
      })
    ).ok,
  );
  const defaultThreadId = [...host.threads.keys()].at(-1)!;
  assert.notEqual(defaultThreadId, threadId);
  modes.set(defaultThreadId, "default");
  const defaultProj = await call("session/projections", { sessionId: defaultThreadId });
  assert.ok(defaultProj.ok);
  assert.equal(
    (defaultProj.value as { values: Record<string, unknown> }).values.codexPlanMode,
    false,
  );
  const defaultCatalog = await rpc.dispatch("commands/list", {
    args: { agentId: defaultThreadId },
  });
  assert.ok(defaultCatalog.ok);
  assert.ok((defaultCatalog.value as { name: string }[]).some(({ name }) => name === "plan"));
  assert.ok((await command(defaultThreadId, "/plan")).ok);
  assert.equal(modes.get(defaultThreadId), "plan");
});

it("keeps draft Plan Mode coherent across capability reads, selection changes and removal", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-plan-draft-race-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChChannel());
  const native = host.request.bind(host);
  let gate: Promise<void> | undefined;
  let reading = () => {};
  let capabilityReads = 0;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "collaborationMode/list") {
      capabilityReads++;
      const pending = gate;
      reading();
      await pending;
      return { data: [{ mode: "plan" }, { mode: "default" }] } as T;
    }
    return native<T>(method, params);
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  sessions.registerCommands(rpc);
  const call = (method: string, request: object) => rpc.dispatch(method, { args: { request } });
  const created = await call("session/create", { cwd: root });
  assert.ok(created.ok);
  const { sessionId } = created.value as { sessionId: string };
  const held = () => {
    const started = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<void>();
    gate = pending.promise;
    reading = started.resolve;
    return {
      started: started.promise,
      release: () => {
        gate = undefined;
        pending.resolve();
      },
    };
  };
  const summaryGate = held();
  const summary = call("session/projections", { sessionId });
  await summaryGate.started;
  assert.ok(
    (await call("session/selectModel", { sessionId, provider: "fake", model: "fake-model" })).ok,
  );
  summaryGate.release();
  const projected = await summary;
  assert.ok(projected.ok);
  const values = (projected.value as { values: Record<string, unknown> }).values;
  assert.deepEqual(values.harnessIdentity, { id: "fake", name: "CH Harness" });
  assert.equal(values.codexPlanMode, null);
  assert.equal(capabilityReads, 1);
  assert.ok(
    (await call("session/selectModel", { sessionId, provider: "codex", model: "gpt-5.4" })).ok,
  );
  for (const kind of ["discard", "close"] as const) {
    // Use a fresh ChSessions per race case because supportsCodexPlanMode() caches per hostEpoch.
    const raceSessions = new ChSessions(
      host,
      new Workspaces(new DataDir(root), root),
      new EventHub(root),
    );
    t.after(() => raceSessions.close());
    const raceRpc = new RpcRegistry();
    raceSessions.register(raceRpc, new StreamRegistry());
    raceSessions.registerCommands(raceRpc);
    await raceSessions.prepareDraft(
      { sessionId, cwd: root },
      { selection: { provider: "codex", model: "gpt-5.4" } },
    );
    const commandGate = held();
    const command = raceRpc.dispatch("commands/execute", {
      args: { agentId: sessionId, line: "/plan" },
    });
    await commandGate.started;
    if (kind === "discard") await raceSessions.discardUnsubmittedDraft(sessionId);
    else await raceSessions.close();
    commandGate.release();
    assert.equal((await command).ok, false, "a removed or closed draft cannot confirm plan mode");
  }
});

it("falls back to existing external Thread catalog on session/modelCatalog without leaking to global or draft catalogs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-session-catalog-fallback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChChannel());
  const native = host.request.bind(host);
  const failedInspection = {
    status: "unavailable",
    error: { code: "unavailable", message: "Eligibility check failed", retryable: true },
  };
  let emptyThread = false;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      return failedInspection as T;
    }
    if (method === "codexhost/thread/inspect" && params.threadId === "external-existing") {
      return {
        owner: "external",
        locked: true,
        harnessId: "fake",
        transportModelId: "codexhost/fake-native",
        effectiveModel: { id: "session-model-a" },
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        catalog: emptyThread
          ? { models: [], thinkingOptions: [] }
          : {
              models: [
                { ref: { id: "session-model-a" }, label: "Session Model A" },
                { ref: { id: "session-model-b" }, label: "Session Model B" },
              ],
              defaultModel: { id: "session-model-a" },
              thinkingOptions: [],
            },
      } as T;
    }
    return native<T>(method, params);
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const call = async <T>(method: string, request?: object): Promise<T> => {
    const result = await rpc.dispatch(method, { args: { request } });
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    return result.value as T;
  };

  // Existing external Thread gets its own session models even though global inspectHarness("fake") failed.
  const sessionCatalog = await call<{
    groups: Array<{ id: string; models: Array<{ id: string }> }>;
    failures: Array<{ id: string }>;
  }>("session/modelCatalog", { sessionId: "external-existing" });
  assert.deepEqual(
    sessionCatalog.groups.find((group) => group.id === "fake")?.models.map((model) => model.id),
    ["session-model-a", "session-model-b"],
  );
  assert.equal(
    sessionCatalog.failures.some((failure) => failure.id === "fake"),
    false,
  );

  // Global and blank draft catalogs must NOT see the session's fallback models.
  const globalCatalog = await call<{
    groups: Array<{ id: string }>;
    failures: Array<{ id: string }>;
  }>("session/modelCatalog");
  assert.equal(
    globalCatalog.groups.some((group) => group.id === "fake"),
    false,
  );
  assert.equal(
    globalCatalog.failures.some((failure) => failure.id === "fake"),
    true,
  );

  const draft = await call<{ sessionId: string }>("session/create", { cwd: root });
  const draftCatalog = await call<{
    groups: Array<{ id: string }>;
    failures: Array<{ id: string }>;
  }>("session/modelCatalog", { sessionId: draft.sessionId });
  assert.equal(
    draftCatalog.groups.some((group) => group.id === "fake"),
    false,
  );
  assert.equal(
    draftCatalog.failures.some((failure) => failure.id === "fake"),
    true,
  );

  // When the Thread itself returns an empty catalog, fall back to the global failure.
  emptyThread = true;
  const emptySessionCatalog = await call<{
    groups: Array<{ id: string }>;
    failures: Array<{ id: string }>;
  }>("session/modelCatalog", { sessionId: "external-existing" });
  assert.equal(
    emptySessionCatalog.groups.some((group) => group.id === "fake"),
    false,
  );
  assert.equal(
    emptySessionCatalog.failures.some((failure) => failure.id === "fake"),
    true,
  );
});

it("refreshes external Thread modelCatalog when refresh: true is requested even if live session catalog is stale", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "web-session-catalog-refresh-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChChannel());
  const native = host.request.bind(host);
  let upgraded = false;
  const inspectRefreshes: boolean[] = [];
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect" && params.harnessId === "fake") {
      inspectRefreshes.push(params.refresh === true);
      return {
        status: "ready",
        catalog: {
          models: [
            { ref: { id: "session-model-a" }, label: "Session Model A" },
            { ref: { id: "session-model-b" }, label: "Session Model B" },
            ...(upgraded ? [{ ref: { id: "session-model-c" }, label: "Session Model C" }] : []),
          ],
          defaultModel: { id: "session-model-a" },
          thinkingOptions: [],
        },
        permissionModes: host.inspection.permissionModes,
        capabilities: host.inspection.permissionModes
          ? host.inspection.capabilities
          : {
              ...host.inspection.capabilities,
              configuration: {
                ...host.inspection.capabilities.configuration,
                selectPermissionMode: false,
              },
            },
      } as T;
    }
    if (method === "codexhost/thread/inspect" && params.threadId === "external-existing") {
      return {
        owner: "external",
        locked: true,
        harnessId: "fake",
        transportModelId: "codexhost/fake-native",
        effectiveModel: { id: "session-model-a" },
        history: { fork: true, forkAcrossCwd: false, rollbackLastTurn: true },
        catalog: {
          models: [
            { ref: { id: "session-model-a" }, label: "Session Model A" },
            { ref: { id: "session-model-b" }, label: "Session Model B" },
          ],
          defaultModel: { id: "session-model-a" },
          thinkingOptions: [],
        },
      } as T;
    }
    return native<T>(method, params);
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const call = async <T>(method: string, request?: object): Promise<T> => {
    const result = await rpc.dispatch(method, { args: { request } });
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    return result.value as T;
  };

  const initial = await call<{ groups: Array<{ id: string; models: Array<{ id: string }> }> }>(
    "session/modelCatalog",
    { sessionId: "external-existing" },
  );
  assert.deepEqual(
    initial.groups.find((group) => group.id === "fake")?.models.map((model) => model.id),
    ["session-model-a", "session-model-b"],
  );

  upgraded = true;
  const refreshed = await call<{ groups: Array<{ id: string; models: Array<{ id: string }> }> }>(
    "session/modelCatalog",
    { sessionId: "external-existing", refresh: true, harnessId: "fake" },
  );
  assert.equal(inspectRefreshes.at(-1), true);
  assert.deepEqual(
    refreshed.groups.find((group) => group.id === "fake")?.models.map((model) => model.id),
    ["session-model-a", "session-model-b", "session-model-c"],
  );
});
