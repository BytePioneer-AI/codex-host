import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { ChSessions } from "../src/ch-sessions.ts";
import { DataDir } from "../src/store.ts";
import { IDLE_VIEW_MS } from "../src/web-thread-state.ts";
import { Workspaces } from "../src/workspaces.ts";
import {
  EventHub,
  RpcRegistry,
  StreamRegistry,
  type StreamHandler,
  type StreamSink,
} from "../src/transport.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

class Streams extends StreamRegistry {
  readonly endpoints = new Map<string, StreamHandler>();
  override register(name: string, handler: StreamHandler): void {
    super.register(name, handler);
    this.endpoints.set(name, handler);
  }
}

for (const active of [false, true]) {
  it(`reconciles running=${active} from a fresh read after a missed status notification`, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "ch-running-recovery-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const host = new FakeChChannel();
    const row = host.add("running-recovery", directory);
    row.status = { type: active ? "idle" : "active" };
    const events = new EventHub(directory);
    const sessions = new ChSessions(
      host,
      new Workspaces(new DataDir(directory), directory),
      events,
    );
    t.after(() => sessions.close());
    const rpc = new RpcRegistry();
    const streams = new Streams();
    sessions.register(rpc, streams);
    const notifications: unknown[] = [];
    const history: unknown[] = [];
    const sink = (id: string, frames: unknown[]): StreamSink => {
      let closed = false;
      const cleanups: Array<() => void> = [];
      const result: StreamSink = {
        id,
        get closed() {
          return closed;
        },
        push: (frame) => frames.push(frame),
        onClose: (cleanup) => cleanups.push(cleanup),
        end: () => {
          closed = true;
          for (const cleanup of cleanups.splice(0)) cleanup();
        },
        fail: (code, message) => {
          throw new Error(`${code}: ${message}`);
        },
      };
      t.after(() => result.end());
      return result;
    };
    events.handler({}, sink("events", notifications));
    assert.ok((await rpc.dispatch("session/list", { args: { request: {} } })).ok);
    // Seed an existing view, then miss the Host notification while not following.
    assert.ok(
      (
        await rpc.dispatch("session/projections", {
          args: { request: { sessionId: row.id } },
        })
      ).ok,
    );
    notifications.length = 0;
    row.status = { type: active ? "active" : "idle" };
    // History deliberately remains completed even when the Host is active:
    // running may reflect other native work and must not be inferred from Turn ends.
    const follow = streams.endpoints.get("session/follow");
    assert.ok(follow);
    await follow(
      { request: { address: { sessionId: row.id }, minTurns: 1, minMessages: 1 } },
      sink("follow", history),
    );
    assert.ok(history.some((frame) => (frame as { type: string }).type === "snapshot"));
    assert.deepEqual(
      notifications.filter((frame) => (frame as { event?: string }).event === "api-session/status"),
      [{ type: "emit", event: "api-session/status", args: [row.id, active] }],
    );
  });
}

it("reconciles unwatched non-head delegated child status immediately on realtime turn completion", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ch-delegated-status-realtime-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const parent = host.add("parent-thread", directory);
  const child = host.add("delegated-child", directory);
  child.parentThreadId = parent.id;
  child.status = { type: "active" };
  const baseRequest = host.request.bind(host);
  let omitChildFromCatalog = false;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/tree/read") {
      return { parents: { [child.id]: parent.id } } as T;
    }
    const result = await baseRequest<T>(method, params);
    if (method !== "codexhost/thread/catalog/read" || !omitChildFromCatalog) return result;
    const catalog = result as {
      threads: Array<{ id: string }>;
      ownership: Array<{ threadId: string }>;
      archivedThreadIds: string[];
    };
    return {
      ...catalog,
      threads: catalog.threads.filter((thread) => thread.id !== child.id),
      ownership: catalog.ownership.filter((owner) => owner.threadId !== child.id),
    } as T;
  };

  const events = new EventHub(directory);
  const sessions = new ChSessions(host, new Workspaces(new DataDir(directory), directory), events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);

  const notifications: Array<{ event?: string; args?: unknown[] }> = [];
  const sink: StreamSink = {
    id: "events",
    get closed() {
      return false;
    },
    push: (frame) => notifications.push(frame as { event?: string; args?: unknown[] }),
    onClose: () => {},
    end: () => {},
    fail: (code, message) => {
      throw new Error(`${code}: ${message}`);
    },
  };
  events.handler({}, sink);

  // First load head page without child, then expand parent to load the non-head child.
  omitChildFromCatalog = true;
  assert.ok((await rpc.dispatch("session/list", { args: { request: {} } })).ok);
  const childrenReply = await rpc.dispatch("session/list", {
    args: { request: { parentSessionId: parent.id } },
  });
  assert.ok(childrenReply.ok);
  notifications.length = 0;

  // Child finishes while unwatched and off the head page.
  child.status = { type: "idle" };
  host.changed(child.id, "turn/completed");

  const deadline = Date.now() + 2_000;
  while (
    !notifications.some(
      (frame) =>
        frame.event === "api-session/status" &&
        frame.args?.[0] === child.id &&
        frame.args?.[1] === false,
    )
  ) {
    if (Date.now() > deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.deepEqual(
    notifications.filter(
      (frame) => frame.event === "api-session/status" && frame.args?.[0] === child.id,
    ),
    [{ type: "emit", event: "api-session/status", args: [child.id, false] }],
  );
});

it("emits api-session/status when a non-head delegated child flips running state during catalog refresh", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ch-delegated-status-catalog-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const parent = host.add("parent-thread", directory);
  const child = host.add("delegated-child", directory);
  child.parentThreadId = parent.id;
  child.status = { type: "active" };
  const baseRequest = host.request.bind(host);
  let omitChildFromCatalog = true;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/tree/read") {
      return { parents: { [child.id]: parent.id } } as T;
    }
    const result = await baseRequest<T>(method, params);
    if (method !== "codexhost/thread/catalog/read" || !omitChildFromCatalog) return result;
    const catalog = result as {
      threads: Array<{ id: string }>;
      ownership: Array<{ threadId: string }>;
      archivedThreadIds: string[];
    };
    return {
      ...catalog,
      threads: catalog.threads.filter((thread) => thread.id !== child.id),
      ownership: catalog.ownership.filter((owner) => owner.threadId !== child.id),
    } as T;
  };

  const events = new EventHub(directory);
  const sessions = new ChSessions(host, new Workspaces(new DataDir(directory), directory), events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);

  const notifications: Array<{ event?: string; args?: unknown[] }> = [];
  events.handler(
    {},
    {
      id: "events",
      get closed() {
        return false;
      },
      push: (frame) => notifications.push(frame as { event?: string; args?: unknown[] }),
      onClose: () => {},
      end: () => {},
      fail: (code, message) => {
        throw new Error(`${code}: ${message}`);
      },
    },
  );

  // Child is initially loaded via parent expansion, then completes without realtime delivery
  // while still absent from headIds on a subsequent archived/paged refresh.
  assert.ok((await rpc.dispatch("session/list", { args: { request: {} } })).ok);
  assert.ok(
    (await rpc.dispatch("session/list", { args: { request: { parentSessionId: parent.id } } })).ok,
  );
  notifications.length = 0;

  // Simulate child returning in catalog rows (with includeArchived=true so headIds is null)
  // after flipping to idle.
  omitChildFromCatalog = false;
  child.status = { type: "idle" };
  assert.ok(
    (await rpc.dispatch("session/list", { args: { request: { includeArchived: true } } })).ok,
  );

  assert.deepEqual(
    notifications.filter(
      (frame) => frame.event === "api-session/status" && frame.args?.[0] === child.id,
    ),
    [{ type: "emit", event: "api-session/status", args: [child.id, false] }],
  );
});

it("keeps publishedCatalog stale when reconcileBackgroundStatus skips emitting summary", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ch-reconcile-skip-catalog-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const row = host.add("skip-catalog", directory);
  row.status = { type: "active" };
  const events = new EventHub(directory);
  const sessions = new ChSessions(host, new Workspaces(new DataDir(directory), directory), events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);

  const notifications: Array<{ event?: string; args?: unknown[] }> = [];
  events.handler(
    {},
    {
      id: "events",
      get closed() {
        return false;
      },
      push: (frame) => notifications.push(frame as { event?: string; args?: unknown[] }),
      onClose: () => {},
      end: () => {},
      fail: (code, message) => {
        throw new Error(`${code}: ${message}`);
      },
    },
  );

  assert.ok((await rpc.dispatch("session/list", { args: { request: {} } })).ok);
  notifications.length = 0;

  const originalCatalogName = sessions.catalog.name.bind(sessions.catalog);
  let failSummary = true;
  sessions.catalog.name = async (id: string) => {
    if (failSummary) throw new Error("catalog name unavailable");
    return originalCatalogName(id);
  };

  row.status = { type: "idle" };
  row.name = "Renamed while summary failed";
  host.changed(row.id, "thread/status/changed");

  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (
      notifications.some(
        (frame) =>
          frame.event === "api-session/status" &&
          frame.args?.[0] === row.id &&
          frame.args?.[1] === false,
      )
    ) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(
    notifications.some((frame) => frame.event === "api-session/added"),
    false,
  );

  failSummary = false;
  notifications.length = 0;
  assert.ok((await rpc.dispatch("session/list", { args: { request: {} } })).ok);
  assert.deepEqual(
    notifications
      .filter((frame) => frame.event === "api-session/added")
      .map(
        (frame) =>
          (frame.args?.[0] as { sessionId: string; projections: { values: { title: string } } })
            .projections.values.title,
      ),
    ["Renamed while summary failed"],
  );
});

it("publishes sequenced catalog projections for dropped views during reconcileBackgroundStatus", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "Date"] });
  const directory = mkdtempSync(join(tmpdir(), "ch-reconcile-dropped-catalog-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const row = host.add("dropped-reconcile", directory);
  row.name = "Initial title";
  row.status = { type: "idle" };
  const events = new EventHub(directory);
  const sessions = new ChSessions(host, new Workspaces(new DataDir(directory), directory), events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);

  const notifications: Array<{ event?: string; args?: unknown[] }> = [];
  const controlFrames: Array<{
    type: string;
    sessionId?: string;
    key?: string;
    value?: unknown;
    seq?: number;
  }> = [];
  const makeSink = (id: string, target: unknown[]): StreamSink => {
    let closed = false;
    const cleanups: Array<() => void> = [];
    const result: StreamSink = {
      id,
      get closed() {
        return closed;
      },
      push: (frame) => target.push(frame),
      onClose: (cleanup) => cleanups.push(cleanup),
      end: () => {
        closed = true;
        for (const cleanup of cleanups.splice(0)) cleanup();
      },
      fail: (code, message) => {
        throw new Error(`${code}: ${message}`);
      },
    };
    t.after(() => result.end());
    return result;
  };
  events.handler({}, makeSink("events", notifications));
  const controlEndpoint = streams.endpoints.get("session/control");
  assert.ok(controlEndpoint);
  await controlEndpoint({}, makeSink("control", controlFrames));

  assert.ok((await rpc.dispatch("session/list", { args: { request: {} } })).ok);
  assert.ok(
    (
      await rpc.dispatch("session/projections", {
        args: { request: { sessionId: row.id } },
      })
    ).ok,
  );
  // Evict the unfollowed idle view so the browser retains sequenced projections without a live view.
  t.mock.timers.tick(IDLE_VIEW_MS + 60_000);
  controlFrames.length = 0;
  notifications.length = 0;

  row.name = "Renamed in background";
  row.status = { type: "active" };
  host.changed(row.id, "thread/status/changed");

  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (
      notifications.some((frame) => frame.event === "api-session/added") &&
      controlFrames.some(
        (frame) =>
          frame.type === "projection" &&
          frame.sessionId === row.id &&
          frame.key === "title" &&
          frame.value === "Renamed in background",
      )
    ) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  const titleFrame = controlFrames.find(
    (frame) =>
      frame.type === "projection" &&
      frame.sessionId === row.id &&
      frame.key === "title" &&
      frame.value === "Renamed in background",
  );
  assert.ok(titleFrame);
  assert.equal(typeof titleFrame.seq, "number");
  assert.equal(
    notifications.some((frame) => frame.event === "api-session/added"),
    true,
  );
});

it("emits api-session/status(false) when a running delegated child completes and archives before catalog refresh", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ch-archived-running-catalog-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const parent = host.add("parent-thread", directory);
  const child = host.add("auto-archived-child", directory);
  child.parentThreadId = parent.id;
  child.status = { type: "active" };

  const events = new EventHub(directory);
  const sessions = new ChSessions(host, new Workspaces(new DataDir(directory), directory), events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);

  const notifications: Array<{ event?: string; args?: unknown[] }> = [];
  events.handler(
    {},
    {
      id: "events",
      get closed() {
        return false;
      },
      push: (frame) => notifications.push(frame as { event?: string; args?: unknown[] }),
      onClose: () => {},
      end: () => {},
      fail: (code, message) => {
        throw new Error(`${code}: ${message}`);
      },
    },
  );

  // Initial list publishes child as running=true.
  assert.ok((await rpc.dispatch("session/list", { args: { request: {} } })).ok);
  notifications.length = 0;

  // Child finishes and auto-archives before the next catalog refresh; the server must still
  // clear its running state instead of skipping archived rows.
  child.status = { type: "idle" };
  host.archivedIds.add(child.id);
  assert.ok((await rpc.dispatch("session/list", { args: { request: { refresh: true } } })).ok);

  assert.deepEqual(
    notifications.filter(
      (frame) => frame.event === "api-session/status" && frame.args?.[0] === child.id,
    ),
    [{ type: "emit", event: "api-session/status", args: [child.id, false] }],
  );
});

it("emits api-session/status(false) when thread/archived arrives after the thread already flipped idle", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ch-archived-running-realtime-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const child = host.add("realtime-archived-child", directory);
  child.status = { type: "active" };

  const events = new EventHub(directory);
  const sessions = new ChSessions(host, new Workspaces(new DataDir(directory), directory), events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new Streams();
  sessions.register(rpc, streams);

  const notifications: Array<{ event?: string; args?: unknown[] }> = [];
  events.handler(
    {},
    {
      id: "events",
      get closed() {
        return false;
      },
      push: (frame) => notifications.push(frame as { event?: string; args?: unknown[] }),
      onClose: () => {},
      end: () => {},
      fail: (code, message) => {
        throw new Error(`${code}: ${message}`);
      },
    },
  );

  assert.ok((await rpc.dispatch("session/list", { args: { request: {} } })).ok);
  notifications.length = 0;

  child.status = { type: "idle" };
  child.archived = true;
  host.changed(child.id, "thread/archived");

  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (
      notifications.some(
        (frame) =>
          frame.event === "api-session/status" &&
          frame.args?.[0] === child.id &&
          frame.args?.[1] === false,
      )
    ) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }

  assert.deepEqual(
    notifications.filter(
      (frame) => frame.event === "api-session/status" && frame.args?.[0] === child.id,
    ),
    [{ type: "emit", event: "api-session/status", args: [child.id, false] }],
  );
});
