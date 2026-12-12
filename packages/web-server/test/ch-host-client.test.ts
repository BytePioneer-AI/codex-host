import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
  CLIENT_THREAD_SECTION_MUTATIONS,
  THREAD_HANDOFF_RETURN_METHOD,
  RELATED_THREADS_HOST_READ_METHOD,
  RELATED_THREADS_READ_METHOD,
} from "@codexhost/shared-contracts";
import { createChHostClient } from "../src/ch-host-client.ts";
import { ChSessions } from "../src/ch-sessions.ts";
import { RelatedThreadsService } from "../src/related-threads.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChChannel, startFakeChChannel } from "./support/ch-channel.ts";
import { FakeChHost, startFakeChDebugger } from "./support/ch-host.ts";
import { defined } from "./support/defined.ts";

const busyMessage =
  "External Native Session is busy. Close it in the other client or wait for its active operation to finish, then retry.";

async function channelFixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "ch-host-errors-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const host = new FakeChChannel();
  host.add("imported", directory);
  const control = await startFakeChChannel(host, directory, "service");
  t.after(() => control.close());
  const client = await createChHostClient({ directory });
  t.after(() => client.close());
  return { directory, host, client };
}

async function fixture(t: TestContext) {
  const { directory, host, client } = await channelFixture(t);
  const sessions = new ChSessions(
    client,
    new Workspaces(new DataDir(directory), directory),
    new EventHub(directory),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  assert.equal((await rpc.dispatch("session/list", { args: {} })).ok, true);
  return { host, client, rpc };
}

it("uses only the running Host's projects even when Web has a different CODEX_HOME", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-host-workspace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const webProject = { id: "web-only", name: "Web only", rootPaths: [root] };
  writeFileSync(
    join(root, ".codex-global-state.json"),
    JSON.stringify({
      "local-projects": { "web-only": webProject },
      "app-server-project-id-by-legacy-project-id-by-host": {
        [`local:${root}`]: { "web-only": "native-web-only" },
      },
    }),
  );
  const host = new FakeChChannel();
  host.add("imported", join(root, "host-project"));
  const dataDirectory = join(root, "host-data");
  const directory = join(dataDirectory, "client-hosts");
  const control = await startFakeChChannel(host, directory, "service");
  t.after(() => control.close());
  const client = await createChHostClient({
    directory,
    launch: { launcher: "/unused", runtime: "/unused", dataDirectory, codexHome: root },
  });
  t.after(() => client.close());
  assert.deepEqual(await client.projects(["imported"]), { ...host.projectSnapshot, pinned: [] });
});

it("reads legacy CDP projects in Desktop order, omitting missing and repeated IDs", async (t) => {
  const host = new FakeChHost();
  const project = (id: string) => ({ id, name: id, rootPaths: [join(tmpdir(), id)] });
  const first = project("first");
  const second = project("second");
  host.projectSnapshot.projects.push(first, second, project("unlisted"));
  host.projectSnapshot.assignments = { assigned: first.id, unrequested: second.id };
  host.projectSnapshot.projectless = ["projectless", "unrequested-projectless"];
  const debuggerServer = await startFakeChDebugger(host, {
    projectOrder: [second.id, "missing", first.id, second.id],
  });
  const client = await createChHostClient({ cdp: debuggerServer.endpoint });
  t.after(async () => {
    client.close();
    await debuggerServer.close();
  });
  assert.deepEqual(await client.projects(["assigned", "projectless"]), {
    projects: [second, first],
    assignments: { assigned: first.id },
    projectless: ["projectless"],
  });
});

it("preserves a busy Host snapshot error in Web history and allows an explicit retry", async (t) => {
  const { host, rpc } = await fixture(t);
  const snapshot = host.snapshot.bind(host);
  let busy = true;
  let reads = 0;
  t.mock.method(host, "snapshot", async (...args: Parameters<typeof snapshot>) => {
    reads++;
    if (busy) throw Object.assign(new Error(busyMessage), { code: -32072 });
    return snapshot(...args);
  });
  const read = () =>
    rpc.dispatch("session/projections", { args: { request: { sessionId: "imported" } } });
  assert.deepEqual(await read(), {
    ok: false,
    error: { code: "host/rejected", message: busyMessage, details: { hostCode: -32072 } },
  });
  assert.equal(reads, 1, "a busy session is not retried automatically");
  busy = false;
  const retried = await read();
  assert.ok(retried.ok);
  const page = await rpc.dispatch("session/page", {
    args: {
      request: {
        address: { sessionId: "imported" },
        throughSeq: (retried.value as { asOfSeq: number }).asOfSeq,
      },
    },
  });
  assert.ok(page.ok);
  assert.match(JSON.stringify(page.value), /existing CH answer/u);
  assert.equal(reads, 2);
  assert.equal(
    host.requests.some(({ method }) => method === "turn/start"),
    false,
  );
});

it("preserves Host error details for ordinary, realtime, and interaction requests", async (t) => {
  const { host, client, rpc } = await fixture(t);
  const realtime = defined(client.realtime);
  t.mock.method(host, "request", async () => {
    throw Object.assign(new Error(busyMessage), { code: -32072 });
  });
  t.mock.method(host, "respond", async () => {
    throw Object.assign(new Error(busyMessage), { code: -32072 });
  });
  const operations = {
    ordinary: () => client.request("turn/start", { threadId: "imported" }),
    realtime: () => realtime.request("turn/start", { threadId: "imported" }),
    response: () =>
      realtime.respond({ epoch: host.epoch, threadId: "imported", requestId: 1, result: {} }),
  };
  for (const [name, operation] of Object.entries(operations)) {
    rpc.register(name, operation);
    assert.deepEqual(await rpc.dispatch(name, {}), {
      ok: false,
      error: { code: "host/rejected", message: busyMessage, details: { hostCode: -32072 } },
    });
  }
});

it("preserves a handback error code across the Host channel without exposing unrelated data", async (t) => {
  const { host, rpc } = await fixture(t);
  let domainCode = "CONFLICT";
  t.mock.method(host, "request", async () => {
    throw Object.assign(new Error("Host diagnostic"), {
      code: -32000,
      data: { code: domainCode, extra: "internal detail" },
    });
  });
  for (const endpoint of ["session/handbackPreview", "session/handback"]) {
    const read = () =>
      rpc.dispatch(endpoint, {
        args: { request: { sourceThreadId: "source", targetThreadId: "target" } },
      });
    domainCode = "CONFLICT";
    let result = await read();
    assert.equal(result.ok, false);
    assert.deepEqual(result.error.details, { hostCode: -32000, code: "CONFLICT" });
    domainCode = "PRIVATE_DIAGNOSTIC";
    result = await read();
    assert.equal(result.ok, false);
    assert.deepEqual(result.error.details, { hostCode: -32000 });
  }
});

const publishedHandback = { code: "DELEGATION_FAILED", published: true, retryable: true };
const confirmedBusy = { code: "THREAD_BUSY", notStarted: true };
const retryableOutage = { code: "RUNTIME_UNREACHABLE", retryable: true };
for (const [name, cases] of [
  [
    "a retryable handback admission outage",
    [
      [THREAD_HANDOFF_RETURN_METHOD, { ...retryableOutage, published: true }, retryableOutage],
      [THREAD_HANDOFF_RETURN_METHOD, { ...retryableOutage, retryable: false }, {}],
      ["turn/start", retryableOutage, {}],
    ],
  ],
  [
    "a published handback",
    [
      [THREAD_HANDOFF_RETURN_METHOD, publishedHandback, publishedHandback],
      [THREAD_HANDOFF_RETURN_METHOD, { ...publishedHandback, published: false }, {}],
      [THREAD_HANDOFF_RETURN_METHOD, { ...publishedHandback, retryable: false }, {}],
      ["turn/start", publishedHandback, {}],
    ],
  ],
  [
    "a confirmed pre-dispatch busy rejection",
    [
      ["turn/start", confirmedBusy, confirmedBusy],
      [THREAD_HANDOFF_RETURN_METHOD, confirmedBusy, confirmedBusy],
      ["turn/start", { ...confirmedBusy, notStarted: false }, {}],
    ],
  ],
] as const) {
  it(`preserves ${name} on the service and legacy CDP transports`, async (t) => {
    const host = new FakeChHost();
    const cdp = await startFakeChDebugger(host);
    const client = await createChHostClient({ cdp: cdp.endpoint });
    t.after(async () => {
      client.close();
      await cdp.close();
    });
    const { client: serviceClient, host: serviceHost } = await channelFixture(t);
    for (const [target, transport] of [
      [host, client],
      [serviceHost, serviceClient],
    ] as const) {
      let wire: Record<string, unknown> = {};
      t.mock.method(target, "request", async () => {
        throw Object.assign(new Error("Host diagnostic"), {
          code: -32000,
          data: { ...wire, diagnostic: "internal detail" },
        });
      });
      for (const [method, data, expected] of cases) {
        wire = data;
        await assert.rejects(transport.request(method, {}), (error: unknown) => {
          assert.ok(error instanceof Error && "details" in error);
          assert.deepEqual(error.details, { hostCode: -32000, ...expected });
          return true;
        });
      }
    }
  });
}

const relatedRequest = {
  hostId: "local",
  parentId: "imported",
  childId: "child",
  kind: "sidechat",
};

async function relatedFixture(t: TestContext) {
  const { host, client } = await channelFixture(t);
  const related = new RelatedThreadsService({ host: client });
  t.after(() => related.close());
  const rpc = new RpcRegistry();
  related.register(rpc, new StreamRegistry());
  const read = () =>
    rpc.dispatch(RELATED_THREADS_READ_METHOD, { args: { request: relatedRequest } });
  return { host, client, read };
}

it("rejects a metadata read and section edit that never reached the disconnected Host", async (t) => {
  const { host, client, rpc } = await fixture(t);
  const disconnected = Promise.withResolvers<void>();
  t.after(
    defined(client.realtime).subscribe((event) => {
      if (event.type === "connection" && !event.online) disconnected.resolve();
    }),
  );
  assert.deepEqual(
    await client.request("codexhost/thread/ownership/list", { threadIds: ["imported"] }),
    {
      threads: [{ threadId: "imported", owner: "external", harnessId: "fake" }],
    },
  );
  // Drop only the event stream: an accidental POST would still reach the fake Host.
  const before = host.requests.length;
  host.connection(false);
  await disconnected.promise;
  await assert.rejects(
    client.request("thread/read", { threadId: "imported", includeTurns: false }),
    {
      code: "host/disconnected",
    },
  );
  const edit = await rpc.dispatch("workspace/createThreadSection", {
    args: { request: { name: "Research" } },
  });
  assert.ok(!edit.ok, "the editor must be able to retry a write that was never sent");
  assert.equal(edit.error.code, "host/disconnected");
  assert.deepEqual(edit.error.details, { requestNotSent: true });
  assert.deepEqual(
    host.requests
      .slice(before)
      .filter(
        ({ method }) =>
          method === "thread/read" || method === CLIENT_THREAD_SECTION_MUTATIONS.create.method,
      ),
    [],
  );
});

it("keeps authoritative relation and authorization denials separate from a disconnect", async (t) => {
  const { host, client, read } = await relatedFixture(t);
  const parent = defined(host.threads.get("imported"));
  parent.archived = false;
  host.add("child", parent.cwd).attachedToThreadId = parent.id;
  const request = host.request.bind(host);
  const modes: unknown[] = [];
  let unauthorized = false;
  t.mock.method(host, "request", async (method: string, params: Record<string, unknown>) => {
    if (method !== RELATED_THREADS_HOST_READ_METHOD) return request(method, params);
    modes.push(params.mode);
    if (unauthorized)
      throw Object.assign(
        new Error("CH is disconnected; reconnect before submitting an operation"),
        {
          code: -32001,
        },
      );
    return {
      mode: "verifyExternalRelation",
      owner: "external",
      verified: false,
      reason: "relation-mismatch",
    };
  });
  for (unauthorized of [false, true]) {
    const result = await read();
    assert.ok(!result.ok);
    assert.equal(result.error.code, "related-thread/not-found");
  }
  await assert.rejects(
    client.request(RELATED_THREADS_HOST_READ_METHOD, {
      ...relatedRequest,
      mode: "verifyExternalRelation",
    }),
    { code: "host/rejected", details: { hostCode: -32001 } },
  );
  assert.deepEqual(modes, [
    "verifyExternalRelation",
    "verifyExternalRelation",
    "verifyExternalRelation",
  ]);
});

it("resynchronizes an obsolete Host snapshot before returning Web history", async (t) => {
  const { host, rpc } = await fixture(t);
  const snapshot = host.snapshot.bind(host);
  let reads = 0;
  t.mock.method(host, "snapshot", async (...args: Parameters<typeof snapshot>) => {
    if (++reads === 1)
      throw Object.assign(new Error("Obsolete Host snapshot; resynchronize after reconnecting"), {
        code: -32094,
      });
    return snapshot(...args);
  });
  const result = await rpc.dispatch("session/projections", {
    args: { request: { sessionId: "imported" } },
  });
  assert.ok(result.ok);
  assert.equal((result.value as { values: { title: string } }).values.title, "imported");
  assert.equal(reads, 2);
});
