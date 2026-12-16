import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { harnessCommandCatalogSchema } from "@codexhost/shared-contracts";
import { ChSessions } from "../src/ch-sessions.ts";
import { DataDir } from "../src/store.ts";
import { Workspaces } from "../src/workspaces.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { FakeChChannel } from "./support/ch-channel.ts";
import { FakeChHost } from "./support/ch-host.ts";
import { withDiscovery } from "./support/harness-commands.ts";

function fixture(t: TestContext, host = new FakeChHost()) {
  const root = mkdtempSync(join(tmpdir(), "ch-commands-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const thread = host.add("existing", root);
  const state = withDiscovery(host);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  sessions.registerCommands(rpc);
  const dispatch = (method: string, request: object) => rpc.dispatch(method, { args: { request } });
  const inspect = (sessionId = thread.id) => dispatch("codexhost/threadCommands", { sessionId });
  const execute = (commandId = "fake.compact", sessionId = thread.id) =>
    dispatch("codexhost/executeThreadCommand", { sessionId, commandId });
  return { host, thread, state, sessions, rpc, dispatch, inspect, execute };
}
it("preserves live/static/unspecified catalogs and native metadata without creating or resuming sessions", async (t) => {
  const { host, state, inspect } = fixture(t);
  for (const source of ["live", "static", undefined] as const) {
    if (source) state.catalog.source = source;
    else delete state.catalog.source;
    assert.deepEqual(await inspect(), { ok: true, value: state.catalog });
  }
  assert.ok(
    host.requests.every((r) =>
      [
        "codexhost/thread/ownership/list",
        "thread/read",
        "codexhost/thread/commands/inspect",
      ].includes(r.method),
    ),
  );
  assert.equal(host.threads.size, 1);
});
it("lists draft catalogs for both Codex and external Harnesses without creating a Thread", async (t) => {
  const { host, state, thread, dispatch, inspect, execute } = fixture(t);
  const externalCreated = await dispatch("session/create", { cwd: thread.cwd });
  assert.ok(externalCreated.ok);
  const externalDraft = (externalCreated.value as { sessionId: string }).sessionId;
  host.requests.length = 0;
  assert.deepEqual(await inspect(externalDraft), { ok: true, value: state.draftCatalog });
  assert.equal((await execute("fake.compact", externalDraft)).ok, false);
  assert.deepEqual(host.requests, [
    {
      method: "codexhost/harness/commands/inspect",
      params: { harnessId: "fake", cwd: thread.cwd },
    },
  ]);

  state.official = true;
  const codexCreated = await dispatch("session/create", { cwd: thread.cwd });
  assert.ok(codexCreated.ok);
  const codexDraft = (codexCreated.value as { sessionId: string }).sessionId;
  host.requests.length = 0;
  assert.deepEqual(await inspect(codexDraft), { ok: true, value: state.draftCatalog });
  assert.deepEqual(host.requests, [
    {
      method: "codexhost/harness/commands/inspect",
      params: { harnessId: "codex", cwd: thread.cwd },
    },
  ]);
  assert.equal(host.threads.size, 1);
});
it("allows official ownership but rejects draft execution, read-only children and missing Threads", async (t) => {
  const { host, thread, dispatch, inspect, execute } = fixture(t);
  const created = await dispatch("session/create", { cwd: thread.cwd });
  assert.ok(created.ok);
  const draft = (created.value as { sessionId: string }).sessionId;
  host.requests.length = 0;
  assert.equal((await execute("fake.compact", draft)).ok, false);
  assert.equal(host.requests.length, 0);
  thread.parentThreadId = "parent";
  assert.equal((await inspect()).ok, false);
  delete thread.parentThreadId;
  thread.canAcceptDirectInput = false;
  assert.equal((await inspect()).ok, false);
  thread.canAcceptDirectInput = true;
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> =>
    method === "codexhost/thread/ownership/list"
      ? ({
          threads: ((params.threadIds as string[] | undefined) ?? []).map((threadId) => ({
            threadId,
            owner: "codex",
          })),
        } as T)
      : request<T>(method, params);
  assert.equal((await inspect()).ok, true);
  host.requests.length = 0;
  assert.equal((await inspect("missing")).ok, false);
  assert.equal(
    host.requests.some((r) => r.method.includes("commands/inspect")),
    false,
  );
});
it("executes by stable ID with no arguments, and rejects unknown/text commands and busy Threads", async (t) => {
  const { host, thread, execute } = fixture(t);
  assert.deepEqual(await execute(), {
    ok: true,
    value: { accepted: true, turnId: "native-command-turn" },
  });
  assert.deepEqual(
    host.requests.find((r) => r.method === "codexhost/thread/command/execute")?.params,
    { threadId: thread.id, commandId: "fake.compact" },
  );
  assert.equal((await execute("fake.skill")).ok, false);
  assert.equal((await execute("missing")).ok, false);
  thread.status.type = "active";
  assert.equal((await execute()).ok, false);
  assert.equal(
    host.requests.filter((r) => r.method === "codexhost/thread/command/execute").length,
    1,
  );
});
it("preserves partial catalog warnings and admits native Codex default review without a text prompt", async (t) => {
  const { host, state, thread, inspect, execute } = fixture(t);
  state.catalog = harnessCommandCatalogSchema.parse({
    commands: [
      { id: "compact", invocation: "/compact", label: "Compact", argumentMode: "none" },
      { id: "hermes.compress", invocation: "/compress", label: "/compress", argumentMode: "text" },
      { id: "review", invocation: "/review", label: "Review", argumentMode: "none" },
    ],
    source: "live",
    warnings: ["Skills unavailable"],
  });
  assert.deepEqual(await inspect(), { ok: true, value: state.catalog });
  assert.equal((await execute("hermes.compress")).ok, true);
  assert.equal((await execute("review")).ok, true);
  assert.deepEqual(
    host.requests
      .filter((r) => r.method === "codexhost/thread/command/execute")
      .map((r) => r.params),
    [
      { threadId: thread.id, commandId: "hermes.compress" },
      { threadId: thread.id, commandId: "review" },
    ],
  );
  assert.equal(
    host.requests.some((r) => r.method === "turn/start"),
    false,
  );
});
it("fences duplicate requests, preserves Host errors and never retries an unknown write", async (t) => {
  const { host, state, inspect, execute } = fixture(t);
  state.failure = "Old Host cannot inspect commands";
  assert.match(JSON.stringify(await inspect()), /Old Host/);
  state.failure = "";
  const gate = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  state.beforeExecute = async () => {
    started.resolve(undefined);
    await gate.promise;
  };
  const first = execute();
  await started.promise;
  assert.equal((await execute()).ok, false);
  state.executionFailure = "Connection lost; outcome unknown";
  gate.resolve(undefined);
  assert.match(JSON.stringify(await first), /outcome unknown/);
  assert.equal(
    host.requests.filter((r) => r.method === "codexhost/thread/command/execute").length,
    1,
  );
});
it("reuses the ready Web Harness catalog, filters usage/unavailable entries, and preserves identity/order", async (t) => {
  const { state, sessions, host } = fixture(t);
  state.extraHarnesses = true;
  const catalog = await sessions.catalog.models();
  assert.deepEqual(
    catalog.groups.map((g) => [g.id, g.name]),
    [
      ["alpha-agent", "Alpha"],
      ["fake", "Twin"],
      ["other", "Twin"],
    ],
  );
  assert.equal(
    host.requests.some((r) => ["thread/start", "turn/start", "thread/resume"].includes(r.method)),
    false,
  );
});

it("leaves /plan off on the previous command path for external Threads and drafts", async (t) => {
  const { host, thread, rpc, dispatch } = fixture(t, new FakeChChannel());
  const created = await dispatch("session/create", { cwd: thread.cwd });
  assert.ok(created.ok);
  const draft = (created.value as { sessionId: string }).sessionId;
  host.requests.length = 0;
  for (const agentId of [thread.id, draft]) {
    const catalog = await rpc.dispatch("commands/list", { args: { agentId } });
    assert.ok(catalog.ok);
    assert.ok(!(catalog.value as { name: string }[]).some(({ name }) => name === "plan"));
    for (const line of ["/plan", "/plan off"]) {
      assert.deepEqual(await rpc.dispatch("commands/execute", { args: { agentId, line } }), {
        ok: true,
        value: null,
      });
    }
  }
  assert.deepEqual(host.requests, [
    { method: "codexhost/thread/ownership/list", params: { threadIds: [thread.id] } },
  ]);
  assert.ok(
    (
      await dispatch("session/prompt", {
        sessionId: thread.id,
        content: [{ type: "text", text: "/plan off" }],
      })
    ).ok,
  );
  assert.deepEqual(host.requests.find(({ method }) => method === "turn/start")?.params.input, [
    { type: "text", text: "/plan off", text_elements: [] },
  ]);
});
