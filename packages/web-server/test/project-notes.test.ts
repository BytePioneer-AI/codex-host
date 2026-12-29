import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { GROUPS_LIST_METHOD } from "@codexhost/shared-contracts";
import { LOCAL_CREDENTIAL } from "../src/auth.ts";
import { ChSessions } from "../src/ch-sessions.ts";
import { WebGroups } from "../src/groups.ts";
import { registerProjectNotes } from "../src/project-notes.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";
import { Workspaces, nativeProjectWorkspaceId } from "../src/workspaces.ts";
import { FakeChHost } from "./support/ch-host.ts";
import { nativeCodex } from "./support/native-codex.ts";

const local = { local: true, credential: LOCAL_CREDENTIAL, release: () => {} };
const workspaceId = nativeProjectWorkspaceId("p");
const read = { op: "list", threadId: "viewer", sourceThreadId: "native-source", workspaceId };
const create = () => ({
  op: "save",
  threadId: "native-source",
  workspaceId,
  confirmed: true,
  kind: "decision",
  text: "Only this decision",
  id: randomUUID(),
});

function fixture(t: TestContext) {
  const dataRoot = mkdtempSync(join(tmpdir(), "web-project-notes-"));
  const host = nativeCodex(new FakeChHost());
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>) =>
    method === GROUPS_LIST_METHOD ? ({ rooms: [] } as T) : request<T>(method, params);
  const events = new EventHub(dataRoot);
  const workspaces = new Workspaces(new DataDir(dataRoot), dataRoot, true);
  const sessions = new ChSessions(host, workspaces, events);
  const groups = new WebGroups(host, events);
  t.after(async () => {
    groups.close();
    await sessions.close();
    rmSync(dataRoot, { force: true, recursive: true });
  });
  const snapshot = host.projectSnapshot;
  for (const id of ["native-source", "viewer", "other"]) {
    const thread = host.add(id, dataRoot, "Private title", false);
    thread.projectId = snapshot.assignments[id] = id === "other" ? "q" : "p";
    if (id.startsWith("native-")) thread.modelProvider = "openai";
  }
  snapshot.projectless = [];
  snapshot.nativeProjects = true;
  snapshot.projects = ["p", "q"].map((id) => ({ id, name: "Same title", rootPaths: [dataRoot] }));
  workspaces.syncNativeProjects(
    snapshot.projects,
    new Map(Object.entries(snapshot.assignments)),
    {},
    new Map(),
  );
  const connect = (displayDirectory = dataRoot) => {
    const rpc = new RpcRegistry();
    registerProjectNotes(rpc, {
      dataRoot,
      displayDirectory,
      chControlDirectory: undefined,
      codexHome: undefined,
      host,
      sessions,
      groups,
      workspaces,
    });
    return (args: object, auth = local, relay = false, loopback = true, signal?: AbortSignal) =>
      rpc.dispatch(
        "codexhost/projectNotes",
        { args },
        auth,
        undefined,
        relay,
        undefined,
        signal,
        loopback,
      );
  };
  return { connect, dataRoot, host, snapshot, sessions, workspaces, call: connect() };
}

it("only shares confirmed text on request and will not replay a deleted save", async (t) => {
  const { connect, call, host, dataRoot } = fixture(t);
  const save = create();
  assert.deepEqual(await call(read), { ok: true, value: { items: [] } });
  assert.equal(existsSync(join(dataRoot, "project-notes-v1")), false);
  assert.equal((await call({ ...save, confirmed: false })).ok, false);
  assert.equal((await call(save)).ok, true);
  assert.equal((await call(save)).ok, true);
  const result = await connect()(read);
  assert.ok(result.ok);
  const { items } = result.value as { items: { savedAt: number }[] };
  assert.equal(items.length, 1);
  assert.deepEqual(items[0], {
    id: save.id,
    text: save.text,
    kind: "decision",
    savedAt: items[0]?.savedAt,
  });
  assert.deepEqual(await connect(join(dataRoot, "different-host"))(read), {
    ok: true,
    value: { items: [] },
  });
  const reads = host.requests.filter((row) => row.method === "thread/read");
  assert.ok(reads.length > 0 && reads.every(({ params }) => params.includeTurns === false));
  assert.ok(!JSON.stringify(host.requests).includes(save.text));
  const remove = {
    op: "delete",
    id: save.id,
    workspaceId,
    threadId: save.threadId,
    confirmed: true,
  };
  assert.deepEqual(await call({ ...remove, threadId: "viewer" }), {
    ok: true,
    value: { deleted: false },
  });
  assert.deepEqual(await call(read), result);
  assert.deepEqual(await call(remove), { ok: true, value: { deleted: true } });
  assert.equal((await call(save)).ok, false);
  assert.deepEqual(await call(read), { ok: true, value: { items: [] } });
});

it("continues past a deleted page boundary without losing scope", async (t) => {
  const { call, connect, snapshot } = fixture(t);
  const oldest = create();
  assert.ok((await call(oldest)).ok);
  for (let i = 0; i < 20; i++) assert.ok((await call(create())).ok);
  const page = await call(read);
  assert.ok(page.ok);
  const { before } = page.value as { before: string };
  assert.ok(before);
  const next = { ...read, before };
  const other = connect();
  assert.deepEqual(
    await other({
      op: "delete",
      confirmed: true,
      workspaceId,
      threadId: oldest.threadId,
      id: before,
    }),
    { ok: true, value: { deleted: true } },
  );
  assert.ok((await other(create())).ok);
  const remaining = await call(next);
  assert.ok(remaining.ok);
  const { items } = remaining.value as { items: { id: string }[] };
  assert.deepEqual(
    items.map(({ id }) => id),
    [oldest.id],
  );
  snapshot.assignments[oldest.threadId] = "q";
  assert.equal((await call(next)).ok, false);
});

it("rechecks local grants and both thread identities before releasing a note", async (t) => {
  const { call, host, snapshot } = fixture(t);
  assert.equal((await call(create())).ok, true);
  assert.equal((await call(read, { ...local, local: false })).ok, false);
  assert.equal((await call(read, local, true)).ok, false);
  assert.equal((await call(read, local, false, false)).ok, false);
  assert.equal((await call({ ...read, sourceThreadId: "other" })).ok, false);
  assert.equal((await call({ ...read, threadId: "other" })).ok, false);
  assert.equal((await call({ ...read, sessionId: "web-remote:peer" })).ok, false);
  for (const id of ["viewer", "native-source"]) {
    const thread = host.threads.get(id)!;
    thread.archived = true;
    assert.equal((await call(read)).ok, false);
    thread.archived = false;
    snapshot.assignments[id] = "q";
    assert.equal((await call(read)).ok, false);
    snapshot.assignments[id] = "p";
  }
  const controller = new AbortController();
  host.projects = async () => {
    controller.abort();
    return snapshot;
  };
  assert.equal((await call(read, local, false, true, controller.signal)).ok, false);
});
