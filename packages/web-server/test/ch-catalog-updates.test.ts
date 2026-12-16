import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it } from "node:test";
import { ChSessions } from "../src/ch-sessions.ts";
import { Workspaces } from "../src/workspaces.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { FakeChHost } from "./support/ch-host.ts";
import { nativeCodex } from "./support/native-codex.ts";

it("deduplicates displayed titles while publishing fallback and cwd changes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-catalog-titles-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  const row = host.add("thread", join(root, "project"), "");
  host.add("same-project", row.cwd, "");
  const events = new EventHub(root);
  const emitted: Array<{ sessionId: string; projections: { values: { title: string } } }> = [];
  events.emit = (event, ...args) => {
    if (event === "api-session/added") emitted.push(args[0] as (typeof emitted)[number]);
  };
  const sessions = new ChSessions(host, new Workspaces(new DataDir(root), root), events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const refresh = async (expected: string[]) => {
    assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
    assert.deepEqual(
      emitted.map((item) => item.projections.values.title),
      expected,
    );
    assert.ok(emitted.every((item) => item.sessionId === row.id));
    emitted.length = 0;
  };
  await refresh([]);
  row.name = " \n ";
  row.preview = " ";
  await refresh([]);
  row.preview = " First prompt ";
  await refresh(["First prompt"]);
  row.name = "First prompt";
  await refresh([]); // changing the title source alone is not a visible change
  row.name = " Stored title ";
  await refresh(["Stored title"]);
  row.name = "Stored title";
  row.preview = "Hidden prompt";
  await refresh([]);
  row.name = "";
  row.preview = "";
  await refresh(["project"]);
  row.cwd = join(root, "other", "project");
  await refresh(["project"]); // cwd is still part of the key even with the same basename
  row.cwd = "";
  await refresh([row.id]);
  await refresh([]);
});

it("retains an omitted official Thread without probing it or broadcasting deletion", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-catalog-codex-gap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChHost());
  const row = host.add("native-thread", "/project");
  row.modelProvider = "openai";
  const request = host.request.bind(host);
  let omit = false;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const value = await request<T>(method, params);
    if (method !== "codexhost/thread/catalog/read" || !omit) return value;
    const catalog = value as {
      threads: Array<{ id: string }>;
      ownership: Array<{ threadId: string }>;
      archivedThreadIds: string[];
    };
    return {
      ...catalog,
      threads: catalog.threads.filter((thread) => thread.id !== row.id),
      ownership: catalog.ownership.filter((owner) => owner.threadId !== row.id),
    } as T;
  };
  const events = new EventHub(root);
  const emitted: Array<{ event: string; args: unknown[] }> = [];
  events.emit = (event, ...args) => emitted.push({ event, args });
  const sessions = new ChSessions(host, new Workspaces(new DataDir(root), root), events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const list = () => rpc.dispatch("session/list", { args: {} });

  assert.ok((await list()).ok);
  omit = true;
  const retained = await list();
  assert.ok(retained.ok);
  assert.deepEqual((retained.value as { items: unknown[] }).items, []);
  assert.equal(host.requests.filter((r) => r.method === "thread/read").length, 0);
  assert.equal(
    emitted.some((entry) => entry.event === "api-session/removed"),
    false,
  );

  host.threads.delete(row.id);
  assert.ok((await list()).ok);
  assert.deepEqual(
    emitted.filter((entry) => entry.event === "api-session/removed").map((entry) => entry.args[0]),
    [],
  );
  const direct = await rpc.dispatch("session/projections", {
    args: { request: { sessionId: row.id } },
  });
  assert.equal(
    direct.ok,
    false,
    "a direct read, not page omission, observes a missing native Thread",
  );
});

it("broadcasts catalog deltas, not every unchanged Thread on every polling tick", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const root = mkdtempSync(join(tmpdir(), "ch-catalog-deltas-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  for (let i = 0; i < 100; i++) host.add(`thread-${i}`, "/project");
  const events = new EventHub(root);
  const emitted: Array<{ event: string; args: unknown[] }> = [];
  events.emit = (event, ...args) => {
    emitted.push({ event, args });
  };
  const sessions = new ChSessions(host, new Workspaces(new DataDir(root), root), events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const list = () => rpc.dispatch("session/list", { args: {} });
  assert.ok((await list()).ok);
  assert.equal(emitted.length, 0, "initial catalog is delivered once by the list response");
  t.mock.timers.tick(10_000);
  await list();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(emitted.length, 0, "an unchanged catalog must not flood the browser with upserts");

  const changed = host.threads.get("thread-2");
  assert.ok(changed);
  changed.name = "Renamed outside Web"; // same-second metadata change must be noticed
  host.add("added", "/project");
  host.threads.delete("thread-5");
  t.mock.timers.tick(10_000);
  await list();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(
    emitted
      .filter((e) => e.event === "api-session/added")
      .map((e) => (e.args[0] as { sessionId: string }).sessionId)
      .sort(),
    ["added", "thread-2"],
  );
  assert.deepEqual(
    emitted.filter((e) => e.event === "api-session/removed").map((e) => e.args[0]),
    ["thread-5"],
  );
  emitted.length = 0;
  await list();
  t.mock.timers.tick(10_000);
  await list();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(emitted.length, 0, "ordinary list calls must not cause duplicate rebroadcasts");

  changed.status = { type: "active" };
  const projects = host.projects.bind(host);
  host.projects = async () => {
    throw new Error("metadata temporarily unavailable");
  };
  assert.equal((await list()).ok, false);
  assert.equal(emitted.length, 0, "failed refresh does not advance the published catalog");
  host.projects = projects;
  assert.ok((await list()).ok);
  assert.deepEqual(
    emitted.map((entry) => entry.event),
    ["api-session/added", "api-session/status"],
  );
  assert.equal((emitted[0]?.args[0] as { running: boolean }).running, true);
  assert.deepEqual(emitted[1]?.args, [changed.id, true]);
});

it("emits api-session/status when catalog refresh observes an opened Session flip to idle before readView", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-catalog-before-readview-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  const row = host.add("opened-active", "/project");
  row.status = { type: "active" };
  const events = new EventHub(root);
  const emitted: Array<{ event: string; args: unknown[] }> = [];
  events.emit = (event, ...args) => {
    emitted.push({ event, args });
  };
  const sessions = new ChSessions(host, new Workspaces(new DataDir(root), root), events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  sessions.register(rpc, streams);

  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  assert.ok(
    (
      await rpc.dispatch("session/projections", {
        args: { request: { sessionId: row.id } },
      })
    ).ok,
  );
  emitted.length = 0;

  // Thread flips to idle and catalog refresh runs before readView is triggered again.
  row.status = { type: "idle" };
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  assert.deepEqual(
    emitted.filter((entry) => entry.event === "api-session/status").map((entry) => entry.args),
    [[row.id, false]],
  );
  assert.equal(
    emitted.some((entry) => entry.event === "api-session/added"),
    true,
  );

  // Subsequent readView observes the already-converged idle state without duplicate status emits.
  emitted.length = 0;
  assert.ok(
    (
      await rpc.dispatch("session/projections", {
        args: { request: { sessionId: row.id } },
      })
    ).ok,
  );
  assert.equal(
    emitted.some((entry) => entry.event === "api-session/status"),
    false,
  );
});
