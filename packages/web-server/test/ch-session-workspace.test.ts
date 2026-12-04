import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { ChSessions } from "../src/ch-sessions.ts";
import { Workspaces, nativeProjectWorkspaceId } from "../src/workspaces.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { FakeChHost } from "./support/ch-host.ts";

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ch-workspace-move-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  const row = host.add("conversation", join(root, "alpha"), "Conversation", false);
  row.projectId = "alpha";
  host.projectSnapshot.nativeProjects = true;
  host.projectSnapshot.projects = [
    { id: "alpha", name: "Alpha", rootPaths: [row.cwd] },
    { id: "beta", name: "Beta", rootPaths: [join(root, "beta")] },
  ];
  host.projectSnapshot.projectless = [];
  // Desktop's legacy assignment may still point at the original project.
  host.projectSnapshot.assignments[row.id] = "alpha";
  const originalRequest = host.request.bind(host);
  let mode: "confirmed" | "reject" | "unconfirmed" = "confirmed";
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method !== "thread/metadata/update") return originalRequest<T>(method, params);
    host.requests.push({ method, params: structuredClone(params) });
    if (mode === "reject") throw new Error("Owner rejected the move");
    if (mode === "confirmed")
      row.projectId = params.projectId === "" ? null : (params.projectId as string);
    return { thread: structuredClone(row) } as T;
  };
  const open = () => {
    host.closed = false;
    const workspaces = new Workspaces(new DataDir(root), root, true);
    const sessions = new ChSessions(host, workspaces, new EventHub(root));
    t.after(() => sessions.close());
    const rpc = new RpcRegistry();
    sessions.register(rpc, new StreamRegistry());
    const call = (method: string, request = {}) => rpc.dispatch(method, { args: { request } });
    return { workspaces, sessions, call };
  };
  return {
    root,
    host,
    row,
    open,
    setMode: (next: typeof mode) => {
      mode = next;
    },
  };
}

it("moves a conversation between projects and to Ungrouped without changing cwd or history, and persists through gateway restart", async (t) => {
  const f = setup(t);
  let current = f.open();
  await current.call("session/list");
  const before = structuredClone({ cwd: f.row.cwd, turns: f.row.turns });
  const beta = nativeProjectWorkspaceId("beta");
  const move = await current.call("workspace/moveSessionToWorkspace", {
    sessionId: f.row.id,
    workspaceId: beta,
  });
  assert.ok(move.ok, move.ok ? undefined : move.error.message);
  assert.equal(current.workspaces.ownerOf(f.row.id)?.workspaceId, beta);
  assert.deepEqual(
    f.host.requests.filter((entry) => entry.method === "thread/metadata/update").at(-1)?.params,
    { threadId: f.row.id, projectId: "beta" },
  );
  assert.deepEqual({ cwd: f.row.cwd, turns: f.row.turns }, before);
  const ungroup = await current.call("workspace/moveSessionToWorkspace", {
    sessionId: f.row.id,
    workspaceId: null,
  });
  assert.ok(ungroup.ok, ungroup.ok ? undefined : ungroup.error.message);
  assert.deepEqual(
    f.host.requests.filter((entry) => entry.method === "thread/metadata/update").at(-1)?.params,
    { threadId: f.row.id, projectId: "" },
  );
  assert.equal(current.workspaces.ownerOf(f.row.id), undefined);
  await current.call("session/list");
  assert.equal(
    current.workspaces.ownerOf(f.row.id),
    undefined,
    "cwd and stale legacy assignments cannot undo explicit ungrouping",
  );
  current.sessions.close();
  current = f.open();
  await current.call("session/list");
  assert.equal(current.workspaces.ownerOf(f.row.id), undefined);
  assert.ok(
    (
      await current.call("workspace/moveSessionToWorkspace", {
        sessionId: f.row.id,
        workspaceId: beta,
      })
    ).ok,
  );
  assert.equal(current.workspaces.isExplicitlyUngrouped(f.row.id), false);
  assert.equal(current.workspaces.ownerOf(f.row.id)?.workspaceId, beta);
  assert.deepEqual({ cwd: f.row.cwd, turns: f.row.turns }, before);
  current.workspaces.setExplicitlyUngrouped(f.row.id, true);
  current.workspaces.forgetSession(f.row.id);
  assert.equal(
    new Workspaces(new DataDir(f.root), f.root, true).isExplicitlyUngrouped(f.row.id),
    false,
  );
});

it("preserves placement when the owner rejects or does not confirm, and rejects stale, remote, child and draft identities", async (t) => {
  const f = setup(t);
  const { workspaces, call } = f.open();
  await call("session/list");
  const beta = nativeProjectWorkspaceId("beta");
  for (const mode of ["reject", "unconfirmed"] as const) {
    f.setMode(mode);
    assert.equal(
      (await call("workspace/moveSessionToWorkspace", { sessionId: f.row.id, workspaceId: beta }))
        .ok,
      false,
    );
    assert.equal(workspaces.ownerOf(f.row.id)?.workspaceId, nativeProjectWorkspaceId("alpha"));
    assert.equal(workspaces.isExplicitlyUngrouped(f.row.id), false);
  }
  f.setMode("confirmed");
  const writesBefore = f.host.requests.filter(
    (entry) => entry.method === "thread/metadata/update",
  ).length;
  const draft = await call("session/create");
  assert.ok(draft.ok);
  const draftId = (draft.value as { sessionId: string }).sessionId;
  for (const request of [
    { sessionId: f.row.id, workspaceId: "deleted" },
    { sessionId: "remote-thread:host:conversation", workspaceId: beta },
    { sessionId: draftId, workspaceId: beta },
    { sessionId: f.row.id },
  ])
    assert.equal((await call("workspace/moveSessionToWorkspace", request)).ok, false);
  f.row.parentThreadId = "parent";
  assert.equal(
    (await call("workspace/moveSessionToWorkspace", { sessionId: f.row.id, workspaceId: beta })).ok,
    false,
  );
  assert.equal(
    f.host.requests.filter((entry) => entry.method === "thread/metadata/update").length,
    writesBefore,
  );
});
