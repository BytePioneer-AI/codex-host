import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { THREAD_TREE_ATTACH_METHOD, THREAD_TREE_DETACH_METHOD } from "@codexhost/shared-contracts";
import { ChSessions } from "../src/ch-sessions.ts";
import { THREAD_TREE_ANCESTOR_LIMIT } from "../src/ch-thread-tree.ts";
import { DataDir } from "../src/store.ts";
import {
  EventHub,
  RpcError,
  RpcRegistry,
  StreamRegistry,
  type StreamHandler,
  type StreamSink,
} from "../src/transport.ts";
import { Workspaces } from "../src/workspaces.ts";
import { FakeChChannel } from "./support/ch-channel.ts";
import { nativeCodex } from "./support/native-codex.ts";
import type { CatalogPage } from "../src/ch-session-page.ts";

class TreeHost extends FakeChChannel {
  parents: Record<string, string> = {};
  handoffs: Record<string, { sourceThreadId: string; createdAtMs: number }> = {};
  pageIds: Set<string> | undefined;
  failures = new Set<string>();
  pathOnlyArchives = new Set<string>();
  override async request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    if (method === "codexhost/thread/tree/read") {
      this.requests.push({ method, params: structuredClone(params) });
      return {
        parents: Object.fromEntries(
          Object.entries(this.parents).filter(([id]) => !this.pinnedIds.includes(id)),
        ),
        ...(params.includeHandoffs === true ? { handoffs: this.handoffs } : {}),
      } as T;
    }
    if (method === THREAD_TREE_ATTACH_METHOD) {
      this.requests.push({ method, params: structuredClone(params) });
      const id = String(params.threadId);
      const parentId = String(params.parentThreadId);
      if (this.failures.has(id)) {
        throw new RpcError("host/rejected", "Remote peer-originated Threads cannot be moved.", {
          hostCode: -32078,
        });
      }
      if (id === parentId || this.parents[parentId] === id) {
        throw new RpcError(
          "host/rejected",
          "Cannot attach a Thread under itself or one of its descendants.",
          { hostCode: -32078 },
        );
      }
      const previous = this.parents[id] ?? null;
      const wasPinned = this.pinnedIds.includes(id);
      if (wasPinned) this.pinnedIds = this.pinnedIds.filter((entry) => entry !== id);
      this.parents[id] = parentId;
      return {
        attached: previous !== parentId || wasPinned,
        parentThreadId: parentId,
        previousParentThreadId: previous,
      } as T;
    }
    if (method === THREAD_TREE_DETACH_METHOD) {
      this.requests.push({ method, params: structuredClone(params) });
      const id = String(params.threadId);
      if (this.failures.has(id)) {
        throw new RpcError("host/rejected", "Remote peer-originated Threads cannot be detached.", {
          hostCode: -32078,
        });
      }
      const previous = this.parents[id] ?? null;
      if (previous !== null) delete this.parents[id];
      return { detached: previous !== null, previousParentThreadId: previous } as T;
    }
    if (
      (method === "thread/archive" || method === "thread/unarchive") &&
      this.failures.has(String(params.threadId))
    ) {
      this.requests.push({ method, params: structuredClone(params) });
      throw new Error("Archive rejected by Host.");
    }
    const result = await super.request<T>(method, params);
    if (method === "codexhost/thread/catalog/read" && this.pageIds) {
      const page = result as CatalogPage;
      const pageIds = this.pageIds;
      page.threads = page.threads.filter((row) => pageIds.has(row.id));
      page.ownership = page.ownership.filter((owner) => pageIds.has(owner.threadId));
      page.officialCursor = {
        live: "older",
        ...(params.includeArchived === true ? { archived: null } : {}),
      };
    }
    if (method === "thread/read") {
      const value = result as { thread: { archived?: boolean } };
      const id = String(params.threadId);
      if (this.pathOnlyArchives.has(id)) {
        delete value.thread.archived;
        Object.assign(value.thread, { path: "C:\\codex\\archived_sessions\\rollout.jsonl" });
      } else {
        value.thread.archived = this.archivedIds.has(id);
      }
    }
    return result;
  }
}
interface TreeProjections {
  values: {
    threadTreeParent?: string | null;
    threadTreeDescendantCount?: number;
    archiveForkParent?: string | null;
    nativeDiscovery?: boolean;
    codexhostHandoffTarget?: string | null;
    threadPromptTitle?: string | null;
  };
}
interface Summary {
  sessionId: string;
  parentSessionId?: string;
  origin?: string;
  projections: TreeProjections;
}
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "web-tree-"));
  const host = new TreeHost();
  const events = new EventHub(directory);
  const workspaces = new Workspaces(new DataDir(directory), directory);
  const sessions = new ChSessions(host, workspaces, events);
  const rpc = new RpcRegistry();
  const handlers = new Map<string, StreamHandler>();
  const streams = new StreamRegistry();
  const origRegister = streams.register.bind(streams);
  streams.register = (endpoint, handler) => {
    handlers.set(endpoint, handler);
    origRegister(endpoint, handler);
  };
  sessions.register(rpc, streams);
  t.after(async () => {
    await sessions.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const dispatch = (method: string, request: object = {}) =>
    rpc.dispatch(method, { args: { request } });
  const call = async <T>(method: string, request: object = {}): Promise<T> => {
    const result = await dispatch(method, request);
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    return result.value as T;
  };
  const add = (id: string) => host.add(id, directory);
  const list = (request: object = {}) => call<{ items: Summary[] }>("session/list", request);
  const mutations = () =>
    host.requests.filter(
      (request) => request.method === "thread/archive" || request.method === "thread/unarchive",
    );
  return {
    host,
    events,
    workspaces,
    sessions,
    rpc,
    handlers,
    streams,
    dispatch,
    call,
    list,
    add,
    mutations,
  };
}
async function wait(check: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Catalog change was not published.");
    await delay(10);
  }
}

it("resolves earlier conversation entries to the current handoff after a cold list read", async (t) => {
  const { host, add, list } = fixture(t);
  for (const id of ["source", "middle", "current", "old-branch", "other"]) add(id);
  host.handoffs = {
    middle: { sourceThreadId: "source", createdAtMs: 2 },
    "old-branch": { sourceThreadId: "source", createdAtMs: 1 },
    current: { sourceThreadId: "middle", createdAtMs: 3 },
  };
  const projections = (await list()).items.map(({ sessionId, projections }) => [
    sessionId,
    projections.values.codexhostHandoffTarget,
  ]);
  assert.deepEqual(Object.fromEntries(projections), {
    source: "current",
    middle: "current",
    current: null,
    "old-branch": null,
    other: null,
  });
  const direct = await list({ sessionId: "source" });
  assert.equal(direct.items[0]?.projections.values.codexhostHandoffTarget, "current");
});

it("falls back to empty tree params only on -32602 and preserves confirmed handoffs on transient errors", async (t) => {
  const { host, add, list, dispatch, call } = fixture(t);
  for (const id of ["source", "middle", "current", "child", "parent"]) add(id);
  host.parents = { child: "parent" };
  host.handoffs = {
    middle: { sourceThreadId: "source", createdAtMs: 1 },
    current: { sourceThreadId: "middle", createdAtMs: 2 },
  };
  const initial = await list();
  assert.equal(
    initial.items.find((row) => row.sessionId === "source")?.projections.values
      .codexhostHandoffTarget,
    "current",
  );
  assert.equal(
    initial.items.find((row) => row.sessionId === "middle")?.projections.values
      .codexhostHandoffTarget,
    "current",
  );

  // Transient and shared-owner disconnect errors on includeHandoffs must propagate without falling back to {} or clearing confirmed handoffs.
  const baseRequest = host.request.bind(host);
  let treeMode: "transient" | "shared-offline" | "legacy" | "normal" = "transient";
  host.requests.length = 0;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/tree/read" && params.includeHandoffs === true) {
      host.requests.push({ method, params: structuredClone(params) });
      if (treeMode === "transient") {
        throw new RpcError("host/rejected", "Temporary tree I/O error", { hostCode: -32603 });
      }
      if (treeMode === "shared-offline") {
        throw new RpcError("host/rejected", "Shared Thread Host is disconnected", {
          hostCode: -32090,
        });
      }
      if (treeMode === "legacy") {
        throw new RpcError("host/rejected", "Invalid Thread tree parameters.", {
          hostCode: -32602,
        });
      }
    }
    return baseRequest<T>(method, params);
  };
  for (const mode of ["transient", "shared-offline"] as const) {
    treeMode = mode;
    host.requests.length = 0;
    const failed = await dispatch("session/list", { sessionId: "source" });
    assert.equal(failed.ok, false);
    assert.deepEqual(
      host.requests
        .filter((request) => request.method === "codexhost/thread/tree/read")
        .map((request) => request.params),
      [{ includeHandoffs: true }],
    );
    const sourceProj = await call<TreeProjections>("session/projections", { sessionId: "source" });
    const middleProj = await call<TreeProjections>("session/projections", { sessionId: "middle" });
    assert.equal(sourceProj.values.codexhostHandoffTarget, "current");
    assert.equal(middleProj.values.codexhostHandoffTarget, "current");
  }

  // Legacy Host rejecting includeHandoffs with -32602 falls back cleanly to {}.
  treeMode = "legacy";
  host.requests.length = 0;
  const legacyPage = await list({ sessionId: "child" });
  assert.deepEqual(
    host.requests
      .filter((request) => request.method === "codexhost/thread/tree/read")
      .map((request) => request.params),
    [{ includeHandoffs: true }, {}],
  );
  assert.equal(
    legacyPage.items.find((row) => row.sessionId === "child")?.projections.values.threadTreeParent,
    "parent",
  );
  const legacySource = await list({ sessionId: "source" });
  assert.equal(
    legacySource.items.find((row) => row.sessionId === "source")?.projections.values
      .codexhostHandoffTarget,
    null,
  );
});

it("supplements a first-page child with deduplicated multilevel ancestors and keeps direct input", async (t) => {
  const { host, add, list, call } = fixture(t);
  for (const id of ["child", "sibling", "parent", "grandparent"]) add(id);
  host.parents = { child: "parent", sibling: "parent", parent: "grandparent" };
  host.pageIds = new Set(["child", "sibling"]);
  const page = await list();
  assert.deepEqual(
    new Set(page.items.map((row) => row.sessionId)),
    new Set(["child", "sibling", "parent", "grandparent"]),
  );
  const child = page.items.find((row) => row.sessionId === "child");
  assert.ok(child);
  assert.equal(child.projections.values.threadTreeParent, "parent");
  assert.equal(child.projections.values.nativeDiscovery, true);
  assert.equal(child.parentSessionId, undefined);
  assert.equal(child.origin, undefined);
  assert.deepEqual(
    host.requests
      .filter((request) => request.method === "thread/read")
      .map((request) => request.params),
    [
      { threadId: "parent", includeTurns: false },
      { threadId: "grandparent", includeTurns: false },
    ],
  );
  await call("session/prompt", {
    sessionId: "child",
    requestId: "send",
    content: [{ type: "text", text: "continue child" }],
    mode: "queue",
  });
  assert.ok(
    host.requests.some(
      (request) => request.method === "turn/start" && request.params.threadId === "child",
    ),
  );
  const direct = await list({ sessionId: "child" });
  assert.deepEqual(
    direct.items.map((row) => row.sessionId),
    ["child", "parent", "grandparent"],
  );
});

it("keeps display lineage in newly opened history projections before another catalog refresh", async (t) => {
  const { host, add, list, call } = fixture(t);
  add("parent");
  add("child");
  host.parents = { child: "parent" };
  await list();
  const projections = await call<{ values: { threadTreeParent?: string | null } }>(
    "session/projections",
    { sessionId: "child" },
  );
  assert.equal(projections.values.threadTreeParent, "parent");
});

for (const notification of ["thread/started", "codexhost/thread/tree/changed"]) {
  it(`pushes delegation relationship changes through the catalog on ${notification}`, async (t) => {
    const { host, add, list, events } = fixture(t);
    add("child");
    add("parent");
    const emitted = t.mock.method(events, "emit");
    await list();
    host.parents = { child: "parent" };
    host.changed("child", notification);
    await wait(() =>
      emitted.mock.calls.some(
        ({ arguments: [event, value] }) =>
          event === "api-session/added" &&
          (value as Summary).sessionId === "child" &&
          (value as Summary).projections.values.threadTreeParent === "parent",
      ),
    );
  });
}

it("bounds missing ancestor reads, deduplicates cycles, and tolerates deleted ancestors", async (t) => {
  const { host, add, list } = fixture(t);
  for (let n = 0; n <= THREAD_TREE_ANCESTOR_LIMIT + 2; n++) {
    add(`thread-${n}`);
    host.parents[`thread-${n}`] = `thread-${n + 1}`;
  }
  host.pageIds = new Set(["thread-0"]);
  const page = await list();
  assert.equal(page.items.length, THREAD_TREE_ANCESTOR_LIMIT + 1);
  assert.equal(
    host.requests.filter((request) => request.method === "thread/read").length,
    THREAD_TREE_ANCESTOR_LIMIT,
  );
});
it("stops ancestor cycles and leaves missing parents as visible orphans", async (t) => {
  const { host, add, list } = fixture(t);
  add("a");
  add("b");
  add("orphan");
  host.pageIds = new Set(["a", "orphan"]);
  host.parents = { a: "b", b: "a", orphan: "deleted" };
  const page = await list();
  assert.deepEqual(new Set(page.items.map((row) => row.sessionId)), new Set(["a", "b", "orphan"]));
  assert.equal(
    host.requests.filter(
      (request) => request.method === "thread/read" && request.params.threadId === "b",
    ).length,
    1,
  );
});

it("marks archived ancestors without showing them in the live page and preserves Subagent semantics", async (t) => {
  const { host, add, list, workspaces } = fixture(t);
  add("parent");
  add("child");
  const subagent = add("subagent");
  subagent.parentThreadId = "child";
  subagent.canAcceptDirectInput = false;
  host.parents = { child: "parent" };
  host.archivedIds.add("parent");
  host.pageIds = new Set(["child", "subagent"]);
  const page = await list();
  assert.ok(!page.items.some((row) => row.sessionId === "parent"));
  assert.ok(workspaces.archivedSessionIds().includes("parent"));
  assert.equal(page.items.find((row) => row.sessionId === "subagent")?.origin, "subagent");
  assert.equal(page.items.find((row) => row.sessionId === "subagent")?.parentSessionId, "child");
});

it("retains archive notifications received while ancestor project metadata is loading", async (t) => {
  const { host, add, list, workspaces } = fixture(t);
  add("child");
  add("parent");
  host.parents = { child: "parent" };
  host.pageIds = new Set(["child"]);
  host.archivedIds.add("parent");
  const waiting = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  t.after(() => release.resolve(undefined));
  let reads = 0;
  const projects = host.projects.bind(host);
  t.mock.method(host, "projects", async () => {
    if (++reads === 2) {
      waiting.resolve(undefined);
      await release.promise;
    }
    return projects();
  });
  const pending = list();
  await waiting.promise;
  host.archivedIds.delete("parent");
  host.changed("parent", "thread/unarchived");
  release.resolve(undefined);
  const page = await pending;
  assert.ok(page.items.some((row) => row.sessionId === "parent"));
  assert.ok(!workspaces.archivedSessionIds().includes("parent"));
});

it("archives and restores all unloaded descendants parent first, and limits child-only archive to its subtree", async (t) => {
  const { host, add, list, call, mutations } = fixture(t);
  for (const id of ["root", "child", "grandchild", "other"]) add(id);
  host.parents = { child: "root", grandchild: "child" };
  host.pageIds = new Set(["root"]);
  await list();
  await call("session/archive", { sessionId: "root" });
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "child", "grandchild"],
  );
  assert.deepEqual([...host.archivedIds], ["root", "child", "grandchild"]);
  host.requests.length = 0;
  await call("session/unarchive", { sessionId: "root" });
  assert.deepEqual(
    mutations().map((request) => [request.method, request.params.threadId]),
    [
      ["thread/unarchive", "root"],
      ["thread/unarchive", "child"],
      ["thread/unarchive", "grandchild"],
    ],
  );
  assert.equal(host.archivedIds.size, 0);
  host.requests.length = 0;
  await call("session/archive", { sessionId: "child" });
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["child", "grandchild"],
  );
  assert.ok(!host.archivedIds.has("root"));
});

it("pin writes publish delegation and Fork isolation, excluding pinned subtrees from archive cascades", async (t) => {
  const { host, add, list, call, mutations, events } = fixture(t);
  nativeCodex(host);
  for (const id of ["root", "child", "grandchild", "sibling", "fork-child"]) add(id);
  const fork = add("native-fork");
  fork.forkedFromId = "root";
  host.parents = { child: "root", grandchild: "child", sibling: "root", "fork-child": fork.id };
  host.pinnedIds = [fork.id];
  const forkSummary = (page: { items: Summary[] }) => {
    const summary = page.items.find((row) => row.sessionId === fork.id);
    assert.ok(summary);
    return summary.projections.values;
  };
  assert.equal(forkSummary(await list({ sessionId: fork.id })).archiveForkParent, null);
  await call("workspace/unpinSession", { sessionId: fork.id });
  const unpinned = forkSummary(await list());
  assert.equal(unpinned.threadTreeParent, null);
  assert.equal(unpinned.archiveForkParent, "root");
  const forkProjections = () =>
    call<TreeProjections>("session/projections", { sessionId: fork.id });
  assert.equal((await forkProjections()).values.archiveForkParent, "root");

  const emitted = t.mock.method(events, "emit");
  await call("workspace/pinSession", { sessionId: fork.id });
  assert.ok(
    emitted.mock.calls.some(
      ({ arguments: [event, value] }) =>
        event === "api-session/added" &&
        (value as Summary).sessionId === fork.id &&
        (value as Summary).projections.values.archiveForkParent === null,
    ),
  );
  assert.equal((await forkProjections()).values.archiveForkParent, null);
  const directForkChild = await list({ sessionId: "fork-child" });
  assert.equal(forkSummary(directForkChild).archiveForkParent, null);
  assert.equal(
    directForkChild.items.find((row) => row.sessionId === "fork-child")?.projections.values
      .threadTreeParent,
    fork.id,
  );

  await call("workspace/pinSession", { sessionId: "child" });
  assert.ok(
    emitted.mock.calls.some(
      ({ arguments: [event, value] }) =>
        event === "api-session/added" &&
        (value as Summary).sessionId === "child" &&
        (value as Summary).projections.values.threadTreeParent === null,
    ),
  );
  const direct = await list({ sessionId: "grandchild" });
  assert.deepEqual(
    direct.items.map((row) => row.sessionId),
    ["grandchild", "child"],
  );
  host.requests.length = 0;
  await call("workspace/archiveSession", { sessionId: "root" });
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "sibling"],
  );
  assert.deepEqual([...host.archivedIds], ["root", "sibling"]);
  assert.deepEqual(host.pinnedIds, [fork.id, "child"]);
  await call("workspace/unarchiveSession", { sessionId: "root" });
  await call("workspace/unpinSession", { sessionId: "child" });
  const restored = await list();
  assert.equal(
    restored.items.find((row) => row.sessionId === "child")?.projections.values.threadTreeParent,
    "root",
  );
  host.requests.length = 0;
  await call("session/archive", { sessionId: "root" });
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "child", "sibling", "grandchild"],
  );
});

it("does not reject or replay a confirmed pin when the following tree refresh fails", async (t) => {
  const { host, add, list, call } = fixture(t);
  add("child");
  await list();
  const request = host.request.bind(host);
  t.mock.method(
    host,
    "request",
    async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "codexhost/thread/tree/read") throw new Error("Tree read unavailable");
      return request<T>(method, params);
    },
  );
  assert.deepEqual(await call("workspace/pinSession", { sessionId: "child" }), {
    pinnedSessionIds: ["child"],
  });
  assert.deepEqual(host.pinWrites, [{ threadId: "child", pinned: true }]);
});

it("uses the same cascade for sidebar Workspace archive and restore commands", async (t) => {
  const { host, add, list, call, mutations } = fixture(t);
  for (const id of ["root", "child", "grandchild"]) add(id);
  host.parents = { child: "root", grandchild: "child" };
  await list();
  const archived = await call<{ archivedSessionIds: string[] }>("workspace/archiveSession", {
    sessionId: "root",
  });
  assert.deepEqual(archived.archivedSessionIds, ["child", "grandchild", "root"]);
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "child", "grandchild"],
  );
  const restored = await call<{ archivedSessionIds: string[] }>("workspace/unarchiveSession", {
    sessionId: "root",
  });
  assert.deepEqual(restored.archivedSessionIds, []);
  assert.equal(host.archivedIds.size, 0);
});

it("reports unloaded and running descendants of a Workspace tree archive in the response", async (t) => {
  const { host, add, list, call, mutations } = fixture(t);
  for (const id of ["root", "child", "rejected"]) add(id);
  add("grandchild").status = { type: "active" };
  host.parents = { child: "root", grandchild: "child", rejected: "root" };
  host.pageIds = new Set(["root"]);
  host.failures.add("rejected");
  await list();
  const result = await call<{ archivedSessionIds: string[]; failedSessionIds?: string[] }>(
    "workspace/archiveSession",
    { sessionId: "root", scope: "tree" },
  );
  assert.deepEqual(result.archivedSessionIds, ["child", "root"]);
  assert.deepEqual(result.failedSessionIds, ["rejected", "grandchild"]);
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "child", "rejected"],
  );
});

it("leaves a loaded running descendant out of a Workspace tree archive", async (t) => {
  const { host, add, list, call, mutations } = fixture(t);
  for (const id of ["root", "child"]) add(id);
  add("child").status = { type: "active" };
  host.parents = { child: "root" };
  await list();
  const result = await call<{ failedSessionIds?: string[] }>("workspace/archiveSession", {
    sessionId: "root",
    scope: "tree",
  });
  assert.deepEqual(result.failedSessionIds, ["child"]);
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root"],
  );
});

it("archives discovered unpinned Fork children with a Workspace tree archive", async (t) => {
  const { host, add, list, call, mutations } = fixture(t);
  nativeCodex(host);
  for (const id of ["root", "native-fork", "native-fork-child", "native-pinned-fork"]) add(id);
  add("native-fork").forkedFromId = "root";
  add("native-pinned-fork").forkedFromId = "root";
  host.parents = { "native-fork-child": "native-fork" };
  host.pinnedIds = ["native-pinned-fork"];
  await list();
  const result = await call<{ archivedSessionIds: string[]; failedSessionIds?: string[] }>(
    "workspace/archiveSession",
    { sessionId: "root", scope: "tree" },
  );
  assert.deepEqual(result.archivedSessionIds, ["native-fork", "native-fork-child", "root"]);
  assert.equal(result.failedSessionIds, undefined);
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "native-fork", "native-fork-child"],
  );
});

it("refreshes the catalog once per cascade rather than once per descendant", async (t) => {
  const { host, add, list, call, mutations } = fixture(t);
  add("root");
  for (let index = 0; index < 30; index++) {
    const id = `child-${index}`;
    add(id);
    host.parents[id] = "root";
  }
  host.pageIds = new Set(["root"]);
  await list();
  for (const method of ["session/archive", "session/unarchive"]) {
    host.requests.length = 0;
    await call(method, { sessionId: "root" });
    assert.equal(mutations().length, 31);
    assert.equal(
      host.requests.filter((request) => request.method === "codexhost/thread/catalog/read").length,
      1,
    );
  }
});

for (const archived of [true, false]) {
  it(`skips descendants already ${archived ? "archived" : "restored"} but still writes the selected Thread and traverses their children`, async (t) => {
    const { host, add, list, call, mutations } = fixture(t);
    for (const id of ["root", "child", "grandchild"]) add(id);
    host.parents = { child: "root", grandchild: "child" };
    host.pageIds = new Set(["root"]);
    if (archived) {
      host.archivedIds.add("root");
      host.archivedIds.add("child");
    } else host.archivedIds.add("grandchild");
    await list({ includeArchived: true });
    host.failures.add("child");
    host.requests.length = 0;
    await call(archived ? "session/archive" : "session/unarchive", { sessionId: "root" });
    assert.deepEqual(
      mutations().map((request) => request.params.threadId),
      ["root", "grandchild"],
    );
    for (const id of ["root", "child", "grandchild"])
      assert.equal(host.archivedIds.has(id), archived);
  });
}

for (const archived of [true, false]) {
  it(`preserves the selected Thread's ${archived ? "archive" : "restore"} error and leaves all descendants untouched`, async (t) => {
    const { host, add, list, dispatch, mutations } = fixture(t);
    const ids = ["root", "child", "grandchild"];
    for (const id of ids) {
      add(id);
      if (!archived) host.archivedIds.add(id);
    }
    host.parents = { child: "root", grandchild: "child" };
    await list({ includeArchived: true });
    host.failures.add("root");
    host.requests.length = 0;
    const result = await dispatch(archived ? "session/archive" : "session/unarchive", {
      sessionId: "root",
    });
    assert.ok(!result.ok);
    assert.equal(result.error.message, "Archive rejected by Host.");
    assert.notEqual(result.error.code, "session/archive-partial");
    assert.deepEqual(
      mutations().map((request) => request.params.threadId),
      ["root"],
    );
    for (const id of ids) assert.equal(host.archivedIds.has(id), !archived);
  });
}

it("refreshes once and preserves restore partial failures", async (t) => {
  const { host, add, list, dispatch, mutations } = fixture(t);
  for (const id of ["root", "child", "grandchild"]) {
    add(id);
    host.archivedIds.add(id);
  }
  host.parents = { child: "root", grandchild: "child" };
  host.pageIds = new Set(["root"]);
  await list({ includeArchived: true });
  host.failures.add("child");
  host.requests.length = 0;
  const result = await dispatch("session/unarchive", { sessionId: "root" });
  assert.ok(!result.ok);
  assert.equal(result.error.code, "session/archive-partial");
  assert.deepEqual(result.error.details, { failedSessionIds: ["child"] });
  assert.deepEqual([...host.archivedIds], ["child"]);
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "child", "grandchild"],
  );
  assert.equal(
    host.requests.filter((request) => request.method === "codexhost/thread/catalog/read").length,
    1,
  );
});

it("reports partial failures without rollback or skipping later descendants", async (t) => {
  const { host, add, dispatch, mutations } = fixture(t);
  for (const id of ["root", "child", "grandchild"]) add(id);
  host.parents = { child: "root", grandchild: "child" };
  host.pageIds = new Set(["root"]);
  host.failures.add("child");
  const result = await dispatch("session/archive", { sessionId: "root" });
  assert.ok(!result.ok);
  assert.equal(result.error.code, "session/archive-partial");
  assert.deepEqual(result.error.details, { failedSessionIds: ["child"] });
  assert.deepEqual([...host.archivedIds], ["root", "grandchild"]);
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "child", "grandchild"],
  );
  host.requests.length = 0;
  const restore = await dispatch("session/unarchive", { sessionId: "root" });
  assert.ok(restore.ok);
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "grandchild"],
  );
  assert.equal(host.archivedIds.size, 0);
});

it("supplements historical native ancestors via ownership/list without calling thread/inspect", async (t) => {
  const { host, add, list, call } = fixture(t);
  nativeCodex(host);
  const child = add("child");
  const parent = add("native-parent");
  parent.modelProvider = "openai";
  const grandparent = add("native-grandparent");
  grandparent.modelProvider = "openai";
  host.parents = { [child.id]: parent.id, [parent.id]: grandparent.id };
  host.pageIds = new Set([child.id]);

  const page = await list();
  assert.deepEqual(
    new Set(page.items.map((row) => row.sessionId)),
    new Set([child.id, parent.id, grandparent.id]),
  );
  assert.equal(
    host.requests.filter((request) => request.method === "codexhost/thread/inspect").length,
    0,
  );
  assert.deepEqual(
    host.requests
      .filter((request) => request.method === "codexhost/thread/ownership/list")
      .flatMap((request) => request.params.threadIds as string[])
      .sort(),
    [grandparent.id, parent.id],
  );

  host.requests.length = 0;
  const snapshotsBefore = host.snapshots;
  await call("session/rename", { sessionId: parent.id, title: "Renamed native parent" });
  await call("workspace/pinSession", { sessionId: parent.id });
  assert.equal(
    host.requests.filter((request) => request.method === "codexhost/thread/inspect").length,
    0,
  );
  assert.equal(host.snapshots, snapshotsBefore);
  assert.equal(host.threads.get(parent.id)?.name, "Renamed native parent");
});

it("hides a path-only archived Codex ancestor from the root page while retaining its edge", async (t) => {
  const { host, add, list, workspaces } = fixture(t);
  nativeCodex(host);
  const parent = add("native-parent");
  const child = add("native-child");
  host.parents[child.id] = parent.id;
  host.pathOnlyArchives.add(parent.id);
  host.pageIds = new Set([child.id]);
  const page = await list();
  assert.ok(workspaces.archivedSessionIds().includes(parent.id));
  assert.ok(!page.items.some((item) => item.sessionId === parent.id));
  assert.equal(
    page.items.find((item) => item.sessionId === child.id)?.projections.values.threadTreeParent,
    parent.id,
  );
});

it("counts off-page archived children before expansion and returns their IDs on cold lists", async (t) => {
  const { host, add, call, workspaces, handlers, streams } = fixture(t);
  workspaces.register(new RpcRegistry(), streams);
  const follow = handlers.get("workspace/follow");
  assert.ok(follow);
  const frames: unknown[] = [];
  const sink: StreamSink = {
    id: "archives",
    push(frame) {
      frames.push(frame);
    },
    end() {},
    fail() {},
    onClose() {},
    closed: false,
  };
  await follow({}, sink);
  nativeCodex(host);
  const parent = add("native-parent");
  const live = add("native-live");
  const archived = add("native-archived");
  const other = add("native-unrelated");
  host.parents = { [live.id]: parent.id, [archived.id]: parent.id };
  host.pageIds = new Set([parent.id]);
  const home = mkdtempSync(join(tmpdir(), "cold-archives-"));
  const before = process.env.CODEX_HOME;
  process.env.CODEX_HOME = home;
  t.after(() => {
    if (before === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = before;
    db.close();
    rmSync(home, { recursive: true, force: true });
  });
  const db = new DatabaseSync(join(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, archived INTEGER)");
  const write = db.prepare("INSERT OR REPLACE INTO threads VALUES (?, ?)");
  write.run(archived.id, 1);
  write.run(other.id, 1);
  write.run(live.id, 0);
  const head = () => call<{ items: Summary[]; archivedSessionIds: string[] }>("session/list");
  const first = await head();
  assert.equal(first.items[0]?.projections.values.threadTreeDescendantCount, 1);
  assert.deepEqual(first.archivedSessionIds, [archived.id]);
  assert.deepEqual(workspaces.localArchivedSessionIds(), []);
  assert.deepEqual(workspaces.archivedSessionIds(), [archived.id]);
  const latestArchive = () =>
    frames.findLast((frame) => (frame as { type: string }).type === "archived");
  assert.deepEqual(latestArchive(), { type: "archived", archivedSessionIds: [archived.id] });
  await follow({}, { ...sink, id: "reconnect" });
  const baseline = frames.at(-1) as { value: { archivedSessionIds: string[] } };
  assert.deepEqual(baseline.value.archivedSessionIds, [archived.id]);
  assert.ok(
    !host.requests.some((r) => r.method === "thread/read" && r.params.threadId === archived.id),
  );
  const children = await call<{ items: Summary[] }>("session/list", { parentSessionId: parent.id });
  assert.ok(children.items.some((r) => r.sessionId === live.id));
  assert.ok(!children.items.some((r) => r.sessionId === archived.id));
  write.run(archived.id, 0);
  host.changed(archived.id, "thread/unarchived");
  assert.deepEqual(workspaces.archivedSessionIds(), []);
  const next = await head();
  assert.equal(next.items[0]?.projections.values.threadTreeDescendantCount, 2);
  assert.ok(!next.archivedSessionIds.includes(archived.id));
  assert.deepEqual(latestArchive(), { type: "archived", archivedSessionIds: [] });
  write.run(archived.id, 1);
  await call("session/list", { parentSessionId: parent.id });
  assert.deepEqual(workspaces.archivedSessionIds(), [archived.id]);
  host.changed(archived.id, "thread/deleted");
  assert.deepEqual(workspaces.archivedSessionIds(), []);
});

it("keeps path-only Codex archives out of cold and cached child pages without losing their parent", async (t) => {
  const { host, add, list, workspaces } = fixture(t);
  nativeCodex(host);
  const parent = add("native-parent");
  const archived = add("native-z-archived");
  const live = add("native-a-live");
  host.parents = { [archived.id]: parent.id, [live.id]: parent.id };
  host.pageIds = new Set([parent.id]);
  host.pathOnlyArchives.add(archived.id);
  await list();
  const query = { parentSessionId: parent.id };
  const first = await list(query);
  assert.ok(!first.items.some((item) => item.sessionId === archived.id));
  assert.ok(first.items.some((item) => item.sessionId === live.id));
  assert.equal(
    first.items.find((item) => item.sessionId === parent.id)?.projections.values
      .threadTreeDescendantCount,
    1,
  );
  assert.ok(workspaces.archivedSessionIds().includes(archived.id));
  const cached = await list(query);
  assert.ok(!cached.items.some((item) => item.sessionId === archived.id));
  const all = await list({ ...query, includeArchived: true });
  assert.equal(
    all.items.find((item) => item.sessionId === archived.id)?.projections.values.threadTreeParent,
    parent.id,
  );
});

it("restores an off-page archived child and its count after an unarchive notification", async (t) => {
  const { host, add, list, workspaces } = fixture(t);
  nativeCodex(host);
  const parent = add("native-parent");
  const child = add("native-child");
  host.parents[child.id] = parent.id;
  host.pageIds = new Set([parent.id]);
  host.pathOnlyArchives.add(child.id);
  await list();
  const query = { parentSessionId: parent.id };
  await list(query);
  assert.ok(workspaces.archivedSessionIds().includes(child.id));

  host.pathOnlyArchives.delete(child.id);
  host.changed(child.id, "thread/unarchived");
  const head = await list();
  const restored = await list(query);
  assert.ok(restored.items.some((item) => item.sessionId === child.id));
  assert.equal(
    head.items.find((item) => item.sessionId === parent.id)?.projections.values
      .threadTreeDescendantCount,
    1,
  );
});

it("paginates local descendants stably across archived discoveries without skipping live rows and propagates transient read errors", async (t) => {
  const { host, call, dispatch, add } = fixture(t);
  nativeCodex(host);
  const parent = add("native-parent-local");
  const liveIds: string[] = [];
  const archivedChildIds = new Set(["native-child-06", "native-child-07"]);
  for (let i = 1; i <= 8; i++) {
    const id = `native-child-0${i}`;
    add(id);
    host.parents[id] = parent.id;
    if (archivedChildIds.has(id)) {
      host.archivedIds.add(id);
    } else {
      liveIds.push(id);
    }
  }
  // Head page only returns parent + native-child-08; remaining 7 children are unloaded and
  // official archived IDs (native-child-06, native-child-07) are omitted from the unarchived head page.
  host.pageIds = new Set([parent.id, "native-child-08"]);
  const head = await call<{ items: Summary[] }>("session/list", {});
  assert.ok(head.items.some((item) => item.sessionId === parent.id));

  const collected = new Set<string>();
  let cursor: string | null | undefined;
  let pages = 0;
  let latestParentCount: number | undefined;
  do {
    const page = await call<{ items: Summary[]; nextCursor: string | null }>("session/list", {
      parentSessionId: parent.id,
      limit: 2,
      ...(cursor ? { cursor } : {}),
    });
    pages += 1;
    for (const item of page.items) {
      if (item.sessionId === parent.id) {
        latestParentCount = item.projections.values.threadTreeDescendantCount;
        continue;
      }
      assert.equal(archivedChildIds.has(item.sessionId), false);
      collected.add(item.sessionId);
    }
    cursor = page.nextCursor;
  } while (cursor !== null && pages < 10);

  assert.equal(cursor, null);
  assert.deepEqual([...collected].sort(), liveIds.sort());
  assert.equal(latestParentCount, liveIds.length);

  // Transient host disconnect during unloaded descendant read must fail rather than mark done.
  const extra = add("native-child-00");
  host.parents[extra.id] = parent.id;
  const origRequest = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "thread/read" && params.threadId === extra.id) {
      throw new RpcError("host/disconnected", "Host temporarily unavailable");
    }
    return origRequest(method, params);
  };
  const failed = await dispatch("session/list", { parentSessionId: parent.id, limit: 20 });
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.equal(failed.error.code, "host/disconnected");
  }
});

it("detaches a delegated child via codexhost/detachThreadParent, pushes live control projections, and maps Host errors", async (t) => {
  const { host, sessions, handlers, dispatch, call, list, add } = fixture(t);
  const parent = add("parent");
  const child = add("child");
  const grandchild = add("grandchild");
  const peerChild = add("peer-child");
  host.parents = {
    [child.id]: parent.id,
    [grandchild.id]: child.id,
    [peerChild.id]: parent.id,
  };

  const before = new Map(
    (await list()).items.map((item) => [item.sessionId, item.projections.values]),
  );
  assert.equal(before.get(child.id)?.threadTreeParent, parent.id);
  assert.equal(before.get(grandchild.id)?.threadTreeParent, child.id);
  assert.equal(before.get(parent.id)?.threadTreeDescendantCount, 3);
  assert.equal(before.get(child.id)?.threadTreeDescendantCount, 1);

  const pushed: Array<{ sessionId?: string; key?: string; value?: unknown }> = [];
  const sink: StreamSink = {
    id: "detach-sink",
    push(event: unknown) {
      pushed.push(event as { sessionId?: string; key?: string; value?: unknown });
    },
    end() {},
    fail() {},
    onClose() {},
    closed: false,
  };
  const control = handlers.get("session/control");
  assert.ok(control);
  await control({}, sink);
  await call("session/page", {
    address: { sessionId: child.id },
    throughSeq: Number.MAX_SAFE_INTEGER,
  });

  // A catalog refresh already captured the old tree when the mutation arrives.
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const result = await request<T>(method, params);
    if (method === "codexhost/thread/tree/read") {
      captured.resolve();
      await release.promise;
    }
    return result;
  };
  const pending = sessions.refreshProjects();
  await captured.promise;
  const moving = call<{ detached: boolean; previousParentThreadId: string | null }>(
    "codexhost/detachThreadParent",
    { sessionId: child.id },
  );
  await wait(() => !Object.hasOwn(host.parents, child.id));
  release.resolve();
  await pending;
  const detached = await moving;
  host.request = request;
  assert.deepEqual(detached, { detached: true, previousParentThreadId: parent.id });

  // Live control stream must receive threadTreeParent=null during detach's refresh before any session/list call.
  assert.equal(
    pushed.findLast((entry) => entry.sessionId === child.id && entry.key === "threadTreeParent")
      ?.value,
    null,
  );

  const after = new Map(
    (await list()).items.map((item) => [item.sessionId, item.projections.values]),
  );
  assert.equal(after.get(child.id)?.threadTreeParent, null);
  assert.equal(after.get(grandchild.id)?.threadTreeParent, child.id);
  assert.equal(after.get(child.id)?.threadTreeDescendantCount, 1);
  assert.equal(after.get(parent.id)?.threadTreeDescendantCount, 1);

  // Remote-peer refusal maps to session/detach-peer-forbidden.
  host.failures.add(peerChild.id);
  const peerRefused = await dispatch("codexhost/detachThreadParent", { sessionId: peerChild.id });
  assert.equal(peerRefused.ok, false);
  if (!peerRefused.ok) {
    assert.equal(peerRefused.error.code, "session/detach-peer-forbidden");
  }

  // Legacy Host (-32601) maps to session/detach-unsupported.
  const origRequest = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === THREAD_TREE_DETACH_METHOD) {
      throw new RpcError("host/rejected", "Method not found", { hostCode: -32601 });
    }
    return origRequest(method, params);
  };
  const unsupported = await dispatch("codexhost/detachThreadParent", { sessionId: grandchild.id });
  assert.equal(unsupported.ok, false);
  if (!unsupported.ok) {
    assert.equal(unsupported.error.code, "session/detach-unsupported");
  }
});

it("publishes top-level summaries when detaching unopened non-first-page native and external children", async (t) => {
  const { host, events, workspaces, sessions, call, list, add } = fixture(t);
  nativeCodex(host);
  const parent = add("native-parent");
  const nativeChild = add("native-offpage-child");
  const nativeGrandchild = add("native-offpage-grandchild");
  const externalChild = add("external-offpage-child");
  const externalGrandchild = add("external-offpage-grandchild");
  host.parents = {
    [nativeChild.id]: parent.id,
    [nativeGrandchild.id]: nativeChild.id,
    [externalChild.id]: parent.id,
    [externalGrandchild.id]: externalChild.id,
  };
  // Only the parent is on the head catalog page; children enter solely through parent expansion.
  host.pageIds = new Set([parent.id]);

  const head = await list();
  assert.deepEqual(
    head.items.map((item) => item.sessionId),
    [parent.id],
  );
  const childrenPage = await list({ parentSessionId: parent.id, limit: 20 });
  const loadedChildren = new Map(
    childrenPage.items.map((item) => [item.sessionId, item.projections.values]),
  );
  assert.equal(loadedChildren.get(nativeChild.id)?.threadTreeParent, parent.id);
  assert.equal(loadedChildren.get(externalChild.id)?.threadTreeParent, parent.id);

  // Detach both children without ever opening them via session/page.
  const emitted = t.mock.method(events, "emit");
  for (const child of [nativeChild, externalChild]) {
    const start = emitted.mock.calls.length;
    const result = await call<{ detached: boolean; previousParentThreadId: string | null }>(
      "codexhost/detachThreadParent",
      { sessionId: child.id },
    );
    assert.deepEqual(result, { detached: true, previousParentThreadId: parent.id });
    const added = emitted.mock.calls
      .slice(start)
      .filter(
        ({ arguments: [event, value] }) =>
          event === "api-session/added" && (value as Summary).sessionId === child.id,
      )
      .map(({ arguments: [, value] }) => value as Summary);
    assert.equal(added.length, 1);
    assert.equal(added[0]?.projections.values.threadTreeParent, null);
    assert.equal(added[0]?.projections.values.threadTreeDescendantCount, 1);
    assert.ok(
      workspaces.list().some((workspace) => workspace.sessionIds.includes(child.id)),
      `Detached child ${child.id} should stay assigned to its workspace`,
    );
  }

  // Subsequent catalog refresh must not emit spurious removals for detached off-page rows.
  const beforeRefresh = emitted.mock.calls.length;
  await sessions.refreshProjects();
  assert.equal(
    emitted.mock.calls
      .slice(beforeRefresh)
      .some(
        ({ arguments: [event, id] }) =>
          event === "api-session/removed" && (id === nativeChild.id || id === externalChild.id),
      ),
    false,
  );
});

it("attaches a thread under another parent via codexhost/attachThreadParent, refreshes tree/pins, and maps Host errors", async (t) => {
  const { host, dispatch, call, list, add } = fixture(t);
  const rootA = add("root-a");
  const standalone = add("standalone");
  const child = add("child");
  const peerChild = add("peer-child");
  host.pinnedIds = [rootA.id, standalone.id];
  host.parents = { [child.id]: rootA.id };

  const before = new Map(
    (await list()).items.map((item) => [item.sessionId, item.projections.values]),
  );
  assert.equal(before.get(standalone.id)?.threadTreeParent, null);
  assert.equal(before.get(rootA.id)?.threadTreeDescendantCount, 1);

  const attached = await call<{
    attached: boolean;
    parentThreadId: string;
    previousParentThreadId: string | null;
  }>("codexhost/attachThreadParent", {
    sessionId: standalone.id,
    parentSessionId: rootA.id,
  });
  assert.deepEqual(attached, {
    attached: true,
    parentThreadId: rootA.id,
    previousParentThreadId: null,
  });

  const after = new Map(
    (await list()).items.map((item) => [item.sessionId, item.projections.values]),
  );
  assert.equal(after.get(standalone.id)?.threadTreeParent, rootA.id);
  assert.equal(after.get(rootA.id)?.threadTreeDescendantCount, 2);

  // Cycle refusal maps to session/attach-cycle.
  const cycleRefused = await dispatch("codexhost/attachThreadParent", {
    sessionId: rootA.id,
    parentSessionId: standalone.id,
  });
  assert.equal(cycleRefused.ok, false);
  if (!cycleRefused.ok) assert.equal(cycleRefused.error.code, "session/attach-cycle");

  // Remote peer refusal maps to session/attach-peer-forbidden.
  host.failures.add(peerChild.id);
  const peerRefused = await dispatch("codexhost/attachThreadParent", {
    sessionId: peerChild.id,
    parentSessionId: rootA.id,
  });
  assert.equal(peerRefused.ok, false);
  if (!peerRefused.ok) assert.equal(peerRefused.error.code, "session/attach-peer-forbidden");

  // Legacy Host (-32601) maps to session/attach-unsupported.
  const origRequest = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === THREAD_TREE_ATTACH_METHOD) {
      throw new RpcError("host/rejected", "Method not found", { hostCode: -32601 });
    }
    return origRequest(method, params);
  };
  const unsupported = await dispatch("codexhost/attachThreadParent", {
    sessionId: child.id,
    parentSessionId: standalone.id,
  });
  assert.equal(unsupported.ok, false);
  if (!unsupported.ok) assert.equal(unsupported.error.code, "session/attach-unsupported");
});

it("publishes updated descendant counts for off-page unopened ancestors when attaching across trees", async (t) => {
  const { host, events, call, list, add } = fixture(t);
  nativeCodex(host);
  const firstPage = add("first-page-only");
  const oldGrandparent = add("old-grandparent");
  const oldParent = add("old-parent");
  const child = add("moving-child");
  const newGrandparent = add("new-grandparent");
  const newParent = add("new-parent");
  host.parents = {
    [oldParent.id]: oldGrandparent.id,
    [child.id]: oldParent.id,
    [newParent.id]: newGrandparent.id,
  };
  host.pageIds = new Set([firstPage.id]);

  // Head page contains only firstPage; load old/new chains purely via targeted reads (unopened).
  await list();
  await list({ sessionId: oldParent.id });
  await list({ sessionId: newParent.id });
  await list({ parentSessionId: oldParent.id, limit: 20 });

  const emitted = t.mock.method(events, "emit");
  const start = emitted.mock.calls.length;
  const attached = await call<{
    attached: boolean;
    parentThreadId: string;
    previousParentThreadId: string | null;
  }>("codexhost/attachThreadParent", {
    sessionId: child.id,
    parentSessionId: newParent.id,
  });
  assert.deepEqual(attached, {
    attached: true,
    parentThreadId: newParent.id,
    previousParentThreadId: oldParent.id,
  });

  // Without calling list(), fallback publishes must update the moved child and both ancestor chains.
  const latestById = new Map<string, Summary>();
  for (const callInfo of emitted.mock.calls.slice(start)) {
    const [event, value] = callInfo.arguments;
    if (event === "api-session/added") {
      const summary = value as Summary;
      latestById.set(summary.sessionId, summary);
    }
  }
  assert.equal(latestById.get(child.id)?.projections.values.threadTreeParent, newParent.id);
  assert.equal(latestById.get(oldParent.id)?.projections.values.threadTreeDescendantCount, 0);
  assert.equal(latestById.get(oldGrandparent.id)?.projections.values.threadTreeDescendantCount, 1);
  assert.equal(latestById.get(newParent.id)?.projections.values.threadTreeDescendantCount, 1);
  assert.equal(latestById.get(newGrandparent.id)?.projections.values.threadTreeDescendantCount, 2);
});
