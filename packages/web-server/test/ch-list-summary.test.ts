import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { ChSessions } from "../src/ch-sessions.ts";
import { DataDir } from "../src/store.ts";
import {
  EventHub,
  RpcRegistry,
  StreamRegistry,
  type StreamHandler,
  type StreamSink,
} from "../src/transport.ts";
import { WebImages, WEB_IMAGE_INPUT, WEB_IMAGE_LIMITS } from "../src/web-images.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChHost } from "./support/ch-host.ts";

interface Summary {
  sessionId: string;
  running: boolean;
  updatedAt: number;
  parentSessionId?: string;
  origin?: string;
  projections: { kind: string; asOfSeq: number; values: Record<string, unknown> };
}

class Streams extends StreamRegistry {
  readonly endpoints = new Map<string, StreamHandler>();
  override register(name: string, handler: StreamHandler): void {
    super.register(name, handler);
    this.endpoints.set(name, handler);
  }
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ch-list-summary-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  host.add("source", root, "Source title");
  const data = new DataDir(root);
  const events = new EventHub(root);
  const upserts: Summary[] = [];
  events.emit = (event, ...args) => {
    if (event === "api-session/added") upserts.push(args[0] as Summary);
  };
  const sessions = new ChSessions(host, new Workspaces(data, root), events, new WebImages(data));
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);
  const call = async <T>(method: string, request?: object): Promise<T> => {
    const result = await rpc.dispatch(method, { args: request ? { request } : {} });
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    return result.value as T;
  };
  const list = async () => (await call<{ items: Summary[] }>("session/list")).items;
  const openStream = async (name: string, request?: object) => {
    const frames: Array<Record<string, unknown>> = [];
    const cleanups: Array<() => void> = [];
    const sink: StreamSink = {
      id: name,
      closed: false,
      push: (frame) => frames.push(structuredClone(frame) as Record<string, unknown>),
      onClose: (cleanup) => cleanups.push(cleanup),
      end: () => {
        for (const cleanup of cleanups.splice(0)) cleanup();
      },
      fail: (code, message) => assert.fail(`${code}: ${message}`),
    };
    t.after(() => sink.end());
    const handler = streams.endpoints.get(name);
    assert.ok(handler);
    await handler(request ? { request } : {}, sink);
    return frames;
  };
  return { root, host, sessions, upserts, call, list, openStream };
}

it("lists Threads without loading history or controls", async (t) => {
  const f = fixture(t);
  const items = await f.list();
  const row = items.find((item) => item.sessionId === "source");
  assert.ok(row);
  assert.ok(
    f.host.requests.every(
      ({ method }) =>
        !["thread/read", "thread/turns/list", "codexhost/harness/inspect"].includes(method),
    ),
  );
});

it("keeps list, detail and catalog updates on conversation recency rather than metadata writes", async (t) => {
  const f = fixture(t);
  const source = f.host.threads.get("source");
  assert.ok(source);
  Object.assign(source, { updatedAt: 2000, recencyAt: 1000 });
  const legacy = f.host.add("legacy", f.root);
  Object.assign(legacy, { recencyAt: null });
  const epoch = f.host.add("epoch", f.root);
  Object.assign(epoch, { recencyAt: 0 });
  const items = await f.list();
  assert.equal(items.find((item) => item.sessionId === "source")?.updatedAt, 1_000_000);
  assert.equal(items.find((item) => item.sessionId === "legacy")?.updatedAt, 2_000_000);
  assert.equal(items.find((item) => item.sessionId === "epoch")?.updatedAt, 0);
  const detail = await f.call<{ values: Record<string, unknown> }>("session/projections", {
    sessionId: "source",
  });
  assert.deepEqual(detail.values.sessionListMetadata, {
    blank: false,
    lastPromptAt: 1_000_000,
    projectPath: f.root,
  });
  source.updatedAt += 1;
  await f.list();
  assert.deepEqual(f.upserts, [], "metadata writes alone do not change the displayed time");
  Object.assign(source, { recencyAt: 1500 });
  await f.list();
  assert.equal(f.upserts.at(-1)?.updatedAt, 1_500_000);
  assert.deepEqual(f.upserts.at(-1)?.projections.values.sessionListMetadata, {
    blank: false,
    lastPromptAt: 1_500_000,
    projectPath: f.root,
  });
});

it("publishes Turn boundary changes without opening history or following external metadata writes", async (t) => {
  const f = fixture(t);
  const row = f.host.threads.get("source")!;
  Object.assign(row, { updatedAt: 69_000, recencyAt: 68_000, codexhostLastStartedAt: 63_896 });
  const [initial] = await f.list();
  assert.equal(initial?.updatedAt, 63_896_000);
  Object.assign(row, { codexhostLastCompletedAt: 65_016 });
  await f.list();
  assert.equal(f.upserts.at(-1)?.updatedAt, 65_016_000);
  assert.partialDeepStrictEqual(f.upserts.at(-1)?.projections.values.sessionListMetadata, {
    lastPromptAt: 65_016_000,
    lastStartedAt: 63_896_000,
    lastCompletedAt: 65_016_000,
  });
  Object.assign(row, { recencyAt: 70_000, codexhostLastStartedAt: 66_000 });
  await f.list();
  Object.assign(row, { codexhostLastStartedAt: 8.64e12 + 1, codexhostLastCompletedAt: -1 });
  await f.list();
  Object.assign(row, { codexhostLastCompletedAt: 65_017 });
  await f.list();
  assert.deepEqual(
    f.upserts.map(({ updatedAt }) => updatedAt),
    [65_016_000, 66_000_000, 66_000_000],
  );
  assert.partialDeepStrictEqual(f.upserts.at(-1)?.projections.values.sessionListMetadata, {
    lastStartedAt: 66_000_000,
    lastCompletedAt: 65_017_000,
  });
  assert.ok(
    f.host.requests.every(({ method }) => !["thread/read", "thread/turns/list"].includes(method)),
  );
});

it("publishes a background completion after a running row leaves the head, not for direct-only rows", async (t) => {
  const f = fixture(t);
  f.host.threadOwnership = (threadId) => ({ threadId, owner: "codex" });
  const running = (id: string) =>
    Object.assign(f.host.add(id, f.root), {
      modelProvider: "openai",
      status: { type: "active" },
      codexhostLastStartedAt: 63_896,
    });
  const task = running("published");
  assert.ok((await f.list()).some((item) => item.sessionId === task.id && item.running));
  const direct = running("direct");
  await f.call("session/list", { sessionId: direct.id });
  const request = f.host.request.bind(f.host);
  f.host.request = async <T>(method: string, params: Record<string, unknown>) => {
    const reply = await request<T>(method, params);
    if (method !== "codexhost/thread/catalog/read") return reply;
    const catalog = reply as { threads: { id: string }[]; ownership: { threadId: string }[] };
    catalog.threads = catalog.threads.filter((row) => row.id === "source");
    catalog.ownership = catalog.ownership.filter((owner) => owner.threadId === "source");
    return reply;
  };
  const head = async () => (await f.list()).map((item) => item.sessionId);
  assert.deepEqual(await head(), ["source"]);
  assert.deepEqual(f.upserts, []);
  for (const row of [task, direct]) {
    Object.assign(row, { status: { type: "idle" }, codexhostLastCompletedAt: 65_016 });
    await f.sessions["reconcileBackgroundStatus"](row.id);
  }
  assert.deepEqual(await head(), ["source"]);
  assert.deepEqual(
    f.upserts.map(({ sessionId, updatedAt }) => [sessionId, updatedAt]),
    [[task.id, 65_016_000]],
  );
});

it("retains loaded Turn boundaries across empty catalog and background status reads", async (t) => {
  const f = fixture(t);
  const row = f.host.threads.get("source")!;
  row.recencyAt = 70_000;
  row.turns = [
    { id: "stopped", status: "interrupted", startedAt: 63_896, completedAt: 65_016, items: [] },
    { id: "missing", status: "completed", items: [] },
    { id: "missing-2", status: "completed", items: [] },
    { id: "invalid", status: "completed", startedAt: 69_000, completedAt: 65_300, items: [] },
    {
      id: "unknown",
      status: "completed",
      startedAt: 68_000,
      completedAt: 68_500,
      items: [],
      codexhostTurnOutcome: { status: "unknown" },
    },
    { id: "live", status: "inProgress", startedAt: 66_000, completedAt: 69_000, items: [] },
  ];
  await f.list();
  const detail = await f.call<{ values: Record<string, unknown> }>("session/projections", {
    sessionId: row.id,
  });
  const expected = {
    lastPromptAt: 66_000_000,
    lastStartedAt: 66_000_000,
    lastCompletedAt: 65_016_000,
  };
  assert.partialDeepStrictEqual(detail.values.sessionListMetadata, { lastStartedAt: 66_000_000 });
  assert.equal(
    Object.hasOwn(detail.values.sessionListMetadata as object, "lastCompletedAt"),
    false,
  );
  const view = f.sessions["threads"].view(row.id)!;
  await view.loadOlder();
  assert.partialDeepStrictEqual(view.log.projections.sessionListMetadata, expected);
  const control = await f.openStream("session/control");
  const [refreshed] = await f.list();
  assert.equal(refreshed?.updatedAt, expected.lastStartedAt);
  assert.partialDeepStrictEqual(refreshed?.projections.values.sessionListMetadata, expected);
  row.status = { type: "active" };
  await f.sessions["reconcileBackgroundStatus"](row.id);
  assert.equal(f.upserts.at(-1)?.running, true);
  assert.partialDeepStrictEqual(f.upserts.at(-1)?.projections.values.sessionListMetadata, expected);
  assert.ok(!control.some((frame) => frame.key === "sessionListMetadata"));
});

it("keeps child and connection hints but excludes unrelated loaded projections from lists and upserts", async (t) => {
  const f = fixture(t);
  const child = f.host.add("child", f.root);
  child.parentThreadId = "source";
  child.status = { type: "active" };
  await f.list();
  for (const sessionId of ["source", "child"]) {
    await f.call("session/projections", { sessionId });
    await f.sessions["threads"].get(sessionId)?.controls;
  }
  const parentView = f.sessions["threads"].view("source");
  const childView = f.sessions["threads"].view("child");
  assert.ok(parentView && childView);
  const catalog = [{ id: "child", label: "Worker", mode: "continuable", activity: "running" }];
  const connection = { state: "reconnecting", message: "Host unavailable" };
  parentView.log.setProjection("subagentCatalog", catalog);
  parentView.log.setProjection("nativeConnection", connection);
  parentView.log.setProjection("nativeInteractionError", "Question reply failed");
  parentView.log.setProjection("testUnrelatedGlobal", "x".repeat(20_000));
  const timing = { settledMs: 1200, lastTurnCompleted: true };
  const usage = {
    uncachedInputTokens: 10,
    outputTokens: 20,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  childView.log.setProjection("subagent", { label: "Worker" });
  childView.log.setProjection("subagentTiming", timing);
  childView.log.setProjection("tokenUsage", usage);
  const source = f.host.threads.get("source");
  assert.ok(source);
  source.name = "Updated title";
  const items = await f.list();
  const parent = items.find((item) => item.sessionId === "source");
  const childRow = items.find((item) => item.sessionId === "child");
  assert.ok(parent && childRow);
  assert.deepEqual(parent.projections.values.subagentCatalog, catalog);
  assert.deepEqual(parent.projections.values.nativeConnection, connection);
  assert.equal(parent.projections.values.nativeInteractionError, "Question reply failed");
  assert.equal(childRow.running, true);
  assert.equal(childRow.parentSessionId, "source");
  assert.equal(childRow.origin, "subagent");
  assert.equal(childRow.projections.values.nativeDiscovery, false);
  assert.deepEqual(childRow.projections.values.subagent, { label: "Worker" });
  assert.deepEqual(childRow.projections.values.subagentTiming, timing);
  assert.deepEqual(childRow.projections.values.tokenUsage, usage);
  const upsert = f.upserts.find((item) => item.sessionId === "source");
  assert.ok(upsert);
  assert.deepEqual(upsert.projections, parent.projections);
  for (const item of [...items, upsert]) {
    for (const key of [
      "testUnrelatedGlobal",
      "permissions",
      "nativePermissions",
      "sessionStats",
      "plan",
      "imageLimits",
    ]) {
      assert.equal(Object.hasOwn(item.projections.values, key), false, key);
    }
  }
  // List omission does not remove the opened Session's complete control values.
  const opened = await f.call<{ values: Record<string, unknown> }>("session/projections", {
    sessionId: "source",
  });
  assert.deepEqual(opened.values.permissions, { currentValue: "ask" });
  assert.ok(opened.values.nativePermissions);
  assert.ok(opened.values.modelSelection);
  assert.deepEqual(opened.values.attachmentInput, WEB_IMAGE_INPUT);
  assert.deepEqual(opened.values.imageLimits, WEB_IMAGE_LIMITS);
  assert.deepEqual(opened.values.plan, { active: false, pending: false });
  assert.equal(opened.values.testUnrelatedGlobal, "x".repeat(20_000));
  const control = await f.openStream("session/control");
  const baseline = control[0]?.value as {
    projections: Record<string, { values: Record<string, unknown> }>;
  };
  assert.deepEqual(
    baseline.projections.source?.values.nativePermissions,
    opened.values.nativePermissions,
  );
  assert.equal(
    baseline.projections.source?.values.testUnrelatedGlobal,
    opened.values.testUnrelatedGlobal,
  );
});

it("projects delegated child running state and Host active flags into list summaries", async (t) => {
  const f = fixture(t);
  const request = f.host.request.bind(f.host);
  f.host.request = (async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/tree/read")
      return { parents: { child: "source" } } as unknown as T;
    return request<T>(method, params);
  }) as typeof f.host.request;
  const child = f.host.add("child", f.root);
  child.status = { type: "active", activeFlags: ["waitingOnApproval"] };

  let items = await f.list();
  let childRow = items.find((item) => item.sessionId === "child");
  assert.ok(childRow);
  assert.equal(childRow.running, true);
  assert.equal(childRow.projections.values.threadTreeParent, "source");
  assert.deepEqual(childRow.projections.values.activeFlags, ["waitingOnApproval"]);

  // A pending-kind change re-emits the row through the same list summary.
  f.upserts.length = 0;
  child.status = { type: "active", activeFlags: ["waitingOnUserInput"] };
  await f.list();
  assert.deepEqual(
    f.upserts.find((item) => item.sessionId === "child")?.projections.values.activeFlags,
    ["waitingOnUserInput"],
  );

  // Completion clears both running and the active flags.
  f.upserts.length = 0;
  child.status = { type: "idle" };
  items = await f.list();
  childRow = items.find((item) => item.sessionId === "child");
  assert.ok(childRow);
  assert.equal(childRow.running, false);
  assert.deepEqual(childRow.projections.values.activeFlags, []);
});

it("keeps draft list/upsert hints light while detail, control and follow retain controls", async (t) => {
  const f = fixture(t);
  const inspect = t.mock.method(f.sessions.catalog, "inspect", async () => {
    throw new Error("List must not inspect draft controls");
  });
  const selection = { provider: "fake", model: "native" };
  await f.sessions.prepareDraft(
    { sessionId: "draft", cwd: f.root },
    { selection, permissionModeId: "ask" },
  );
  const draft = (await f.list()).find((item) => item.sessionId === "draft");
  assert.ok(draft);
  assert.deepEqual(draft.projections.values, {
    harnessIdentity: { id: "fake", name: "CH Harness" },
  });
  assert.deepEqual(f.upserts[0]?.projections, draft.projections);
  assert.equal(inspect.mock.calls.length, 0);
  inspect.mock.restore();
  const opened = await f.call<{ values: Record<string, unknown> }>("session/projections", {
    sessionId: "draft",
  });
  assert.deepEqual(opened.values.modelSelection, { lastUsed: null, next: selection });
  assert.deepEqual(opened.values.permissions, { currentValue: "ask" });
  assert.ok(opened.values.nativePermissions);
  assert.deepEqual(opened.values.attachmentInput, WEB_IMAGE_INPUT);
  assert.deepEqual(opened.values.imageLimits, WEB_IMAGE_LIMITS);
  const control = await f.openStream("session/control");
  const baseline = control[0]?.value as { projections: Record<string, unknown> };
  assert.deepEqual(baseline.projections.draft, { ...draft.projections, values: opened.values });
  const follow = await f.openStream("session/follow", { address: { sessionId: "draft" } });
  assert.deepEqual(follow[0]?.projections, baseline.projections.draft);
  await f.call("session/selectModel", { sessionId: "draft", ...selection });
  assert.deepEqual(f.upserts.at(-1)?.projections, draft.projections);
  assert.ok(control.some((frame) => frame.key === "nativePermissions"));
});

it("tracks group sidebar visibility transitions in list metadata and catalog keys", async (t) => {
  const f = fixture(t);
  let visibility = {
    hiddenIds: new Set<string>(["source"]),
    visibleIds: new Set<string>(),
  };
  f.sessions.setHiddenGroupVisibilityProvider(() => visibility);

  const initial = await f.list();
  const initialMeta = initial.find((item) => item.sessionId === "source")?.projections.values
    .sessionListMetadata as Record<string, unknown> | undefined;
  assert.equal(initialMeta?.showInSidebar, false);

  // Flipping the group member back to visible must invalidate catalogKey and emit an upsert.
  f.upserts.length = 0;
  visibility = {
    hiddenIds: new Set<string>(),
    visibleIds: new Set<string>(["source"]),
  };
  const revealed = await f.list();
  const revealedMeta = revealed.find((item) => item.sessionId === "source")?.projections.values
    .sessionListMetadata as Record<string, unknown> | undefined;
  assert.equal(revealedMeta?.showInSidebar, undefined);
  assert.equal(f.upserts.length, 1);
  assert.equal(
    (f.upserts[0]?.projections.values.sessionListMetadata as Record<string, unknown> | undefined)
      ?.showInSidebar,
    undefined,
  );

  // Schedule-owned hidden threads stay hidden even if listed as a visible group member.
  const scheduled = f.host.add("sched-thread", f.root, "Scheduled run");
  scheduled.showInSidebar = false;
  scheduled.scheduleRef = { scheduleId: "sched-1", runId: "run-1", runNumber: 1 };
  visibility = {
    hiddenIds: new Set<string>(),
    visibleIds: new Set<string>(["sched-thread"]),
  };
  const withSchedule = await f.list();
  const schedMeta = withSchedule.find((item) => item.sessionId === "sched-thread")?.projections
    .values.sessionListMetadata as Record<string, unknown> | undefined;
  assert.equal(schedMeta?.showInSidebar, false);
});
