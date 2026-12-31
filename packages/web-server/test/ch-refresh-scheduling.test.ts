import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { ChRealtime } from "../src/ch-realtime.ts";
import { ChSessions } from "../src/ch-sessions.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcError, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChHost } from "./support/ch-host.ts";
import { FakeChChannel } from "./support/ch-channel.ts";

it("refreshes usage for a followed thread on compaction", (t) => {
  const host = new FakeChChannel();
  const updates: string[] = [];
  const realtime = new ChRealtime(host.realtime, {
    thread: async () => {},
    usage: (id) => updates.push(id),
    catalog: async () => {},
    connection: () => {},
    reset: () => {},
    error: (_, error) => {
      throw error;
    },
  });
  t.after(() => realtime.close());
  realtime.follow("thread");
  host.changed("thread", "thread/compacted");
  assert.deepEqual(updates, ["thread"]);
});

it("keeps an accepted Turn's pending completion when the Host drops during debounce", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = new FakeChChannel();
  const reads: string[] = [];
  const waiting = new Set(["kept", "gone"]);
  const realtime = new ChRealtime(host.realtime, {
    awaitingFirstHistory: (id) => waiting.has(id),
    thread: async (id) => {
      reads.push(id);
    },
    usage: () => {},
    catalog: async () => {},
    connection: () => {},
    reset: () => {},
    error: (_, error) => {
      throw error;
    },
  });
  t.after(() => realtime.close());
  host.changed("kept", "turn/completed");
  host.changed("gone", "turn/completed");
  host.connection(false);
  waiting.delete("gone");
  host.connection(true);
  t.mock.timers.tick(200);
  await settle();
  assert.deepEqual(reads, ["kept"]);
});

it("bounds first history transport retries and resumes on reconnection without another Turn", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = new FakeChChannel();
  const reads: string[] = [];
  const errors: string[] = [];
  let offline = true;
  const realtime = new ChRealtime(host.realtime, {
    awaitingFirstHistory: () => true,
    thread: async (id) => {
      reads.push(id);
      if (id === "empty") throw new RpcError("host/initial-history-unavailable", "still empty");
      if (offline) throw new RpcError("host/disconnected", "snapshot interrupted");
    },
    usage: () => {},
    catalog: async () => {},
    connection: () => {},
    reset: () => {},
    error: (id) => {
      errors.push(id);
    },
  });
  t.after(() => realtime.close());
  host.changed("empty", "turn/completed");
  host.changed("pending", "turn/completed");
  for (const ms of [200, 1000, 5000]) {
    t.mock.timers.tick(ms);
    await settle();
  }
  assert.deepEqual(reads, ["empty", "pending", "pending"]);
  assert.deepEqual(errors, ["pending", "pending"]);
  host.connection(false);
  offline = false;
  host.connection(true);
  t.mock.timers.tick(200);
  await settle();
  assert.deepEqual(reads, ["empty", "pending", "pending", "pending"]);
});

async function settle() {
  for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function setup(
  t: TestContext,
  host: FakeChHost = new FakeChChannel(),
  options: { attachClient?: boolean } = {},
) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  let now = 0;
  t.mock.method(Date, "now", () => now);
  const tick = async (ms: number) => {
    now += ms;
    t.mock.timers.tick(ms);
    await settle();
  };
  const root = mkdtempSync(join(tmpdir(), "ch-refresh-"));
  const row = host.add("thread", join(root, "a"));
  const workspaces = new Workspaces(new DataDir(root), root);
  const events = new EventHub(root);
  const sessions = new ChSessions(host, workspaces, events);
  const connectClient = () => {
    let closeSink = () => {};
    let closed = false;
    events.handler(
      {},
      {
        id: "test-client",
        get closed() {
          return closed;
        },
        push: () => {},
        end: () => {
          closed = true;
        },
        fail: () => {
          closed = true;
        },
        onClose: (cb) => {
          closeSink = cb;
        },
      },
    );
    return () => {
      if (closed) return;
      closed = true;
      closeSink();
    };
  };
  const disconnect = options.attachClient === false ? () => {} : connectClient();
  t.after(async () => {
    disconnect();
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const list = (request?: Record<string, unknown>) =>
    rpc.dispatch("session/list", { args: request ? { request } : {} });
  assert.ok((await list()).ok);
  await tick(100);
  host.requests.length = 0;
  const directoryReads = () =>
    host.requests.filter((r) => r.method === "codexhost/thread/catalog/read");
  return {
    host,
    row,
    workspaces,
    sessions,
    rpc,
    events,
    tick,
    list,
    directoryReads,
    root,
    connectClient,
    disconnect,
  };
}

it(
  "retries an unopened Thread's changed project after a failed periodic summary",
  { timeout: 3000 },
  async (t) => {
    const host = new FakeChChannel();
    const b = await setup(t, host);
    const updates: string[] = [];
    const updated = Promise.withResolvers<void>();
    b.events.emit = (event, ...args) => {
      if (event !== "api-session/added") return;
      const summary = args[0] as {
        sessionId: string;
        projections: { values: { sessionListMetadata: { projectPath: string } } };
      };
      if (summary.sessionId === "thread") {
        updates.push(summary.projections.values.sessionListMetadata.projectPath);
        updated.resolve();
      }
    };
    const request = host.request.bind(host);
    let offline = true;
    host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "codexhost/harness/plugins/list" && offline)
        throw new Error("Host temporarily unavailable");
      return request<T>(method, params);
    };
    for (const listener of host.listeners)
      listener({
        type: "harness-inspection-changed",
        harnessId: "fake",
        directoryChanged: true,
        cursor: { epoch: host.epoch, sequence: ++host.sequence },
      });
    const root = join(b.root, "b");
    host.projectSnapshot.projects.push({ id: "b", name: "B", rootPaths: [root] });
    host.projectSnapshot.assignments.thread = "b";
    await b.tick(60_000);
    assert.equal(b.workspaces.ownerOf("thread")?.path, root);
    assert.deepEqual(updates, []);
    offline = false;
    await b.tick(10_000);
    await updated.promise;
    assert.deepEqual(updates, [root]);
    await b.tick(60_000);
    assert.deepEqual(updates, [root]);
    assert.equal(b.directoryReads().length, 0);
  },
);

it("skips idle workspace polls and reconciles native projects and pins after a minute", async (t) => {
  const b = await setup(t);
  const projects = t.mock.method(b.host, "projects");
  const pins = t.mock.method(b.host, "pins");
  b.host.projectSnapshot.projects.push({ id: "b", name: "B", rootPaths: [join(b.root, "b")] });
  b.host.projectSnapshot.assignments.thread = "b";
  b.host.pinnedIds = ["thread"];
  for (let i = 0; i < 5; i++) await b.tick(10_000);
  assert.equal(projects.mock.callCount(), 0);
  assert.equal(pins.mock.callCount(), 0);
  await b.tick(10_000);
  assert.equal(projects.mock.callCount(), 1);
  assert.equal(pins.mock.callCount(), 1);
  assert.equal(b.directoryReads().length, 0);
  assert.equal(
    b.host.requests.some((r) => r.method === "codexhost/thread/ownership/list"),
    false,
  );
  assert.equal(b.workspaces.ownerOf("thread")?.path, join(b.root, "b"));
  assert.equal(b.row.cwd, join(b.root, "a"));
  assert.deepEqual(b.workspaces.pinnedSessionIds(), ["thread"]);

  b.host.add("missed-notification", join(b.root, "c"));
  for (let i = 0; i < 6; i++) await b.tick(10_000);
  assert.equal(
    b.directoryReads().length,
    0,
    "realtime catalog relies on ChRealtime invalidations instead of unconditional 60s full listAll() polling",
  );
  // Explicit refresh still reconciles against the Host on demand.
  assert.ok((await b.list({ refresh: true })).ok);
  assert.equal(b.directoryReads().length, 1);
  assert.ok(b.workspaces.ownerOf("missed-notification"));
});

it("refreshes on lifecycle notifications and reconnect instead of waiting for the fallback", async (t) => {
  const host = new FakeChChannel();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> =>
    method === "codexhost/thread/sections/list"
      ? ({ sections: [] } as T)
      : request<T>(method, params);
  const b = await setup(t, host);
  for (const method of [
    "turn/started",
    "turn/completed",
    "thread/started",
    "thread/name/updated",
    "thread/archived",
    "thread/unarchived",
  ]) {
    host.requests.length = 0;
    host.changed("thread", method);
    await b.tick(100);
    assert.equal(b.directoryReads().length, 1, method);
  }
  const waitForAdded = (sessionId: string) => {
    const origEmit = b.events.emit.bind(b.events);
    let resolve = () => {};
    let settled = false;
    const done = new Promise<void>((res) => {
      resolve = res;
    });
    b.events.emit = (event, ...args) => {
      origEmit(event, ...args);
      if (
        !settled &&
        event === "api-session/added" &&
        (args[0] as { sessionId?: string } | undefined)?.sessionId === sessionId
      ) {
        settled = true;
        b.events.emit = origEmit;
        resolve();
      }
    };
    return done;
  };
  const newUnsectionedAdded = waitForAdded("new-unsectioned");
  host.add("new-unsectioned", b.root);
  host.changed("new-unsectioned", "thread/started");
  for (const listener of host.listeners) {
    listener({
      type: "sections-changed",
      cursor: { epoch: host.epoch, sequence: ++host.sequence },
    });
  }
  await b.tick(100);
  await newUnsectionedAdded;
  await settle();
  assert.ok(b.workspaces.ownerOf("new-unsectioned"));
  const projectPath = join(b.root, "moved-project");
  host.projectSnapshot.projects.push({ id: "moved", name: "Moved", rootPaths: [projectPath] });
  host.projectSnapshot.assignments.thread = "moved";
  for (const type of ["projects-changed", "sections-changed"] as const) {
    for (const listener of host.listeners) {
      listener({ type, cursor: { epoch: host.epoch, sequence: ++host.sequence } });
    }
  }
  await b.tick(100);
  assert.equal(b.workspaces.ownerOf("thread")?.path, projectPath);
  host.pinnedIds = ["thread"];
  host.changed("thread", "codexhost/thread/pins/changed");
  await b.tick(100);
  assert.deepEqual(b.workspaces.pinnedSessionIds(), ["thread"]);
  host.connection(false);
  await b.tick(10_000);
  host.requests.length = 0;
  host.add("while-offline", b.root);
  host.pinnedIds = [];
  host.connection(true);
  await b.tick(100);
  assert.equal(b.directoryReads().length, 1);
  assert.ok(b.workspaces.ownerOf("while-offline"));
  assert.deepEqual(b.workspaces.pinnedSessionIds(), []);
});

it("syncs rows discovered by direct reads before the native fallback", async (t) => {
  const b = await setup(t);
  b.host.add("direct", join(b.root, "direct"));
  assert.ok((await b.list({ sessionId: "direct" })).ok);
  assert.equal(b.workspaces.ownerOf("direct"), undefined);
  await b.tick(10_000);
  assert.ok(b.workspaces.ownerOf("direct"));
  assert.equal(b.directoryReads().length, 0);
});

it("waits for an organization read before satisfying a concurrent full refresh", async (t) => {
  const b = await setup(t);
  const projects = b.host.projects.bind(b.host);
  let release = () => {};
  let reads = 0;
  b.host.projects = async () => {
    reads++;
    if (reads === 1)
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    return projects();
  };
  await b.tick(60_000);
  const full = b.list();
  await settle();
  assert.equal(b.directoryReads().length, 0);
  await b.tick(10_000);
  assert.equal(reads, 1, "a pending organization read does not overlap another poll");
  release();
  assert.ok((await full).ok);
  assert.equal(b.directoryReads().length, 1);
  assert.equal(reads, 3, "the requested head refresh reads definitions and loaded-ID assignments");
});

it("retains confirmed organization on failure and ignores a read after close", async (t) => {
  const b = await setup(t);
  const original = b.host.projects.bind(b.host);
  b.host.projects = async () => {
    throw new Error("project metadata unavailable");
  };
  const owner = b.workspaces.ownerOf("thread");
  await b.tick(60_000);
  assert.deepEqual(b.workspaces.ownerOf("thread"), owner);
  assert.equal(b.directoryReads().length, 0);
  b.host.projects = original;
  b.host.pinnedIds = ["thread"];
  await b.tick(10_000);
  assert.deepEqual(b.workspaces.pinnedSessionIds(), ["thread"]);

  let release = () => {};
  b.host.projects = async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return { projects: [], assignments: {}, projectless: ["thread"] };
  };
  await b.tick(60_000);
  await b.sessions.close();
  release();
  await settle();
  assert.deepEqual(b.workspaces.ownerOf("thread"), owner);
  b.host.requests.length = 0;
  await b.tick(60_000);
  assert.equal(b.host.requests.length, 0);
});

it("keeps the ten-second full catalog check for legacy CDP", async (t) => {
  const b = await setup(t, new FakeChHost());
  await b.tick(10_000);
  assert.equal(b.directoryReads().length, 1);
  assert.ok(b.directoryReads().every((r) => r.params.includeArchived === false));
});

it("waits for native pins before publishing a complete first-page result", async (t) => {
  const b = await setup(t);
  const emitted: unknown[] = [];
  b.events.emit = (event, ...args) => {
    if (event === "api-session/added") emitted.push(args[0]);
  };
  let release = () => {};
  b.host.pins = async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return [];
  };
  b.row.name = "Updated";
  const full = b.list({ refresh: true });
  await settle();
  assert.equal(emitted.length, 0);
  release();
  assert.ok((await full).ok);
  assert.equal(emitted.length, 1);
});

it("pauses periodic polling when zero Web clients are connected and syncs on first connect", async (t) => {
  const b = await setup(t, new FakeChChannel(), { attachClient: false });
  const projectCalls: number[] = [];
  const originalProjects = b.host.projects.bind(b.host);
  b.host.projects = async (ids) => {
    projectCalls.push(ids.length);
    return originalProjects(ids);
  };
  b.host.projectSnapshot.projects.push({ id: "b", name: "B", rootPaths: [join(b.root, "b")] });
  b.host.projectSnapshot.assignments.thread = "b";

  for (let i = 0; i < 7; i++) await b.tick(10_000);
  assert.equal(projectCalls.length, 0, "no periodic project sync runs with 0 clients");
  assert.equal(b.directoryReads().length, 0, "no catalog refresh runs with 0 clients");

  const disconnect = b.connectClient();
  t.after(disconnect);
  await settle();
  assert.equal(projectCalls.length, 1, "first client connect triggers stale workspace/pin sync");
  assert.equal(
    b.directoryReads().length,
    0,
    "realtime catalog keeps avoiding unconditional full listAll() polling on reconnect",
  );
  assert.equal(b.workspaces.ownerOf("thread")?.title, "B");
});

it("pauses legacy periodic catalog polling with zero Web clients and refreshes on first connect", async (t) => {
  const legacy = await setup(t, new FakeChHost(), { attachClient: false });
  legacy.host.add("added-while-idle", join(legacy.root, "idle"));
  for (let i = 0; i < 2; i++) await legacy.tick(10_000);
  assert.equal(legacy.directoryReads().length, 0, "no legacy catalog poll runs with 0 clients");

  const disconnectLegacy = legacy.connectClient();
  t.after(disconnectLegacy);
  await settle();
  assert.equal(
    legacy.directoryReads().length,
    1,
    "first client connect triggers stale legacy catalog refresh",
  );
  assert.ok(legacy.workspaces.ownerOf("added-while-idle"));
});
