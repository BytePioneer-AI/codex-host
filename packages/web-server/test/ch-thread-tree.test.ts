import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { THREAD_TREE_DETACH_METHOD } from "@codexhost/shared-contracts";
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
    if (method === "thread/list") {
      this.requests.push({ method, params: structuredClone(params) });
      const parentThreadId =
        typeof params.parentThreadId === "string" ? params.parentThreadId : undefined;
      const rows = [...this.threads.values()].filter(
        (thread) =>
          this.archivedIds.has(thread.id) === Boolean(params.archived) &&
          (parentThreadId === undefined || thread.parentThreadId === parentThreadId),
      );
      return {
        data: rows.map((row) => ({ ...structuredClone(row), turns: [] })),
        nextCursor: null,
      } as T;
    }
    const result = await super.request<T>(method, params);
    if (method === "codexhost/thread/catalog/read") {
      const page = result as CatalogPage;
      if (params.officialCursor !== undefined) {
        // A cursor continuation reads official branches only; external metadata is complete on page one.
        const nativeIds = new Set(
          page.ownership.filter((owner) => owner.owner === "codex").map((owner) => owner.threadId),
        );
        page.threads = page.threads.filter((row) => nativeIds.has(String(row.id)));
        page.ownership = page.ownership.filter((owner) => nativeIds.has(owner.threadId));
        page.archivedThreadIds = page.archivedThreadIds.filter((id) => nativeIds.has(id));
      }
      if (this.pageIds) {
        const pageIds = this.pageIds;
        page.threads = page.threads.filter((row) => pageIds.has(row.id));
        page.ownership = page.ownership.filter((owner) => pageIds.has(owner.threadId));
        page.officialCursor = {
          live: "older",
          ...(params.includeArchived === true ? { archived: null } : {}),
        };
      }
    }
    if (method === "thread/read") {
      const value = result as { thread: { archived?: boolean } };
      value.thread.archived = this.archivedIds.has(String(params.threadId));
    }
    return result;
  }
}
interface TreeProjections {
  values: {
    threadTreeParent?: string | null;
    threadTreeDescendantCount?: number;
    threadTreeArchiveDescendantCount?: number;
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

it("excludes a pinned delegation child from the archive descendant count and tree cascade", async (t) => {
  const { host, add, list, call, mutations } = fixture(t);
  for (const id of ["root", "child"]) add(id);
  host.parents = { child: "root" };
  await call("workspace/pinSession", { sessionId: "child" });
  const page = await list();
  assert.equal(
    page.items.find((row) => row.sessionId === "root")?.projections.values
      .threadTreeArchiveDescendantCount,
    0,
  );
  await call("workspace/archiveSession", { sessionId: "root", scope: "tree" });
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root"],
  );
  assert.deepEqual([...host.archivedIds], ["root"]);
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

it("archives the complete delegation tree for explicit tree scope and rejects unknown scopes", async (t) => {
  const { host, add, list, call, dispatch, mutations } = fixture(t);
  for (const id of ["root", "child", "grandchild", "other"]) add(id);
  host.parents = { child: "root", grandchild: "child" };
  host.pageIds = new Set(["root"]);
  await list();
  const invalid = await dispatch("workspace/archiveSession", { sessionId: "root", scope: "all" });
  assert.ok(!invalid.ok);
  assert.equal(invalid.error.code, "session/archive-invalid");
  const archived = await call<{ archivedSessionIds: string[] }>("workspace/archiveSession", {
    sessionId: "root",
    scope: "tree",
  });
  assert.deepEqual(archived.archivedSessionIds, ["child", "grandchild", "root"]);
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "child", "grandchild"],
  );
  assert.ok(!host.archivedIds.has("other"));
  host.requests.length = 0;
  const restored = await call<{ archivedSessionIds: string[] }>("workspace/unarchiveSession", {
    sessionId: "root",
    scope: "single",
  });
  assert.deepEqual([...restored.archivedSessionIds].sort(), ["child", "grandchild"]);
  host.requests.length = 0;
  await call("workspace/archiveSession", { sessionId: "root", scope: "single" });
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root"],
  );
});

it("skips active descendants without stopping them and reports archive partial", async (t) => {
  const { host, add, list, dispatch, mutations } = fixture(t);
  for (const id of ["root", "child", "grandchild", "sibling"]) add(id);
  const child = host.threads.get("child");
  assert.ok(child);
  child.status = { type: "active" };
  host.parents = { child: "root", grandchild: "child", sibling: "root" };
  await list();
  const result = await dispatch("workspace/archiveSession", { sessionId: "root", scope: "tree" });
  assert.ok(!result.ok);
  assert.equal(result.error.code, "session/archive-partial");
  assert.deepEqual(result.error.details, {
    failedSessionIds: ["child"],
    parentArchived: true,
  });
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "sibling", "grandchild"],
  );
  assert.deepEqual([...host.archivedIds].sort(), ["grandchild", "root", "sibling"]);
});

it("skips unloaded active descendants after reading their state and reports archive partial", async (t) => {
  const { host, add, list, dispatch, mutations } = fixture(t);
  for (const id of ["root", "child", "grandchild", "sibling"]) add(id);
  const child = host.threads.get("child");
  assert.ok(child);
  child.status = { type: "active" };
  host.parents = { child: "root", grandchild: "child", sibling: "root" };
  host.pageIds = new Set(["root"]);
  await list();
  const result = await dispatch("workspace/archiveSession", { sessionId: "root", scope: "tree" });
  assert.ok(!result.ok);
  assert.equal(result.error.code, "session/archive-partial");
  assert.deepEqual(result.error.details, {
    failedSessionIds: ["child"],
    parentArchived: true,
  });
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "sibling", "grandchild"],
  );
  assert.deepEqual([...host.archivedIds].sort(), ["grandchild", "root", "sibling"]);
});

it("skips an unloaded External member whose native subagent is active", async (t) => {
  const { host, add, list, dispatch, mutations } = fixture(t);
  add("root");
  add("member");
  host.parents = { member: "root" };
  host.pageIds = new Set(["root", "member"]);
  await list();
  const subagent = add("subagent");
  subagent.parentThreadId = "member";
  subagent.status = { type: "active" };

  const result = await dispatch("workspace/archiveSession", { sessionId: "root", scope: "tree" });
  assert.ok(!result.ok);
  assert.equal(result.error.code, "session/archive-partial");
  assert.deepEqual(result.error.details, {
    failedSessionIds: ["member"],
    parentArchived: true,
  });
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root"],
  );
  assert.deepEqual([...host.archivedIds], ["root"]);
  assert.ok(
    host.requests.some(
      (request) =>
        request.method === "thread/list" &&
        request.params.parentThreadId === "member" &&
        Array.isArray(request.params.sourceKinds) &&
        request.params.sourceKinds.includes("subAgentThreadSpawn"),
    ),
  );
});

it("skips registered descendants whose status became active after their row was cached", async (t) => {
  const { host, add, list, dispatch, mutations } = fixture(t);
  for (const id of ["root", "child", "grandchild", "sibling"]) add(id);
  host.parents = { child: "root", grandchild: "child", sibling: "root" };
  await list();
  const child = host.threads.get("child");
  assert.ok(child);
  // The Host starts running the child without pushing a catalog status update.
  child.status = { type: "active" };
  const result = await dispatch("workspace/archiveSession", { sessionId: "root", scope: "tree" });
  assert.ok(!result.ok);
  assert.equal(result.error.code, "session/archive-partial");
  assert.deepEqual(result.error.details, {
    failedSessionIds: ["child"],
    parentArchived: true,
  });
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "sibling", "grandchild"],
  );
  assert.deepEqual([...host.archivedIds].sort(), ["grandchild", "root", "sibling"]);
});

it("confirms an unloaded archived native Codex descendant before publishing archive counts", async (t) => {
  const { host, add, list } = fixture(t);
  nativeCodex(host);
  add("native-root");
  add("native-child");
  host.parents = { "native-child": "native-root" };
  host.archivedIds.add("native-child");
  host.pageIds = new Set(["native-root"]);
  const page = await list();
  const root = page.items.find((row) => row.sessionId === "native-root");
  assert.equal(root?.projections.values.threadTreeArchiveDescendantCount, 0);
  assert.equal(root?.projections.values.threadTreeDescendantCount, 1);
});

it("counts live grandchildren through an unloaded archived native Codex bridge", async (t) => {
  const { host, add, list } = fixture(t);
  nativeCodex(host);
  add("native-root");
  add("native-bridge");
  add("native-leaf");
  host.parents = { "native-bridge": "native-root", "native-leaf": "native-bridge" };
  host.archivedIds.add("native-bridge");
  host.pageIds = new Set(["native-root"]);
  const page = await list();
  const root = page.items.find((row) => row.sessionId === "native-root");
  assert.equal(root?.projections.values.threadTreeArchiveDescendantCount, 1);
  assert.equal(root?.projections.values.threadTreeDescendantCount, 2);
});

it("reconfirms unloaded native descendants after an offline reset invalidates known archive state", async (t) => {
  const { host, add, list } = fixture(t);
  nativeCodex(host);
  add("native-parent");
  add("native-child");
  host.parents = { "native-child": "native-parent" };
  host.archivedIds.add("native-child");
  host.pageIds = new Set(["native-parent"]);
  const initial = await list();
  assert.equal(
    initial.items.find((row) => row.sessionId === "native-parent")?.projections.values
      .threadTreeArchiveDescendantCount,
    0,
  );
  // A restore notification marks the unloaded descendant as known live state.
  host.archivedIds.delete("native-child");
  host.changed("native-child", "thread/unarchived");
  const restored = await list();
  assert.equal(
    restored.items.find((row) => row.sessionId === "native-parent")?.projections.values
      .threadTreeArchiveDescendantCount,
    1,
  );
  // The Host archives it again while offline; reconnect must not trust pre-disconnect knowledge.
  host.connection(false);
  host.archivedIds.add("native-child");
  host.connection(true);
  host.requests.length = 0;
  const reconnected = await list();
  assert.equal(
    reconnected.items.find((row) => row.sessionId === "native-parent")?.projections.values
      .threadTreeArchiveDescendantCount,
    0,
  );
  assert.ok(
    host.requests.some(
      (request) =>
        request.method === "codexhost/thread/catalog/read" &&
        request.params.includeArchived === true,
    ),
  );
});

it("keeps a restored descendant restored when an older archive snapshot syncs during refresh", async (t) => {
  const { host, add, list, events } = fixture(t);
  add("root");
  add("child");
  host.parents = { child: "root" };
  host.pageIds = new Set(["root"]);
  const initial = await list();
  assert.equal(
    initial.items.find((row) => row.sessionId === "root")?.projections.values
      .threadTreeArchiveDescendantCount,
    1,
  );
  host.archivedIds.add("child");
  const emitted = t.mock.method(events, "emit");
  const paused = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const projects = host.projects.bind(host);
  t.mock.method(host, "projects", async (ids?: string[]) => {
    if (Array.isArray(ids) && ids.length > 0) {
      paused.resolve();
      await release.promise;
    }
    return projects();
  });
  const pending = list({ refresh: true });
  await paused.promise;
  host.archivedIds.delete("child");
  host.changed("child", "thread/unarchived");
  release.resolve();
  const page = await pending;
  assert.equal(
    page.items.find((row) => row.sessionId === "root")?.projections.values
      .threadTreeArchiveDescendantCount,
    1,
  );
  const addedRoot = emitted.mock.calls.filter(
    ({ arguments: [event, value] }) =>
      event === "api-session/added" &&
      (value as Summary).sessionId === "root" &&
      (value as Summary).projections.values.threadTreeArchiveDescendantCount !== undefined,
  );
  assert.equal(
    (addedRoot.at(-1)?.arguments[1] as Summary | undefined)?.projections.values
      .threadTreeArchiveDescendantCount,
    1,
  );
});

it("confirms archived External descendants without miscounting live ones on a cold direct lookup", async (t) => {
  const archived = fixture(t);
  archived.add("root");
  archived.add("child");
  archived.host.parents = { child: "root" };
  archived.host.archivedIds.add("child");
  const direct = await archived.list({ sessionId: "root" });
  assert.equal(
    direct.items.find((row) => row.sessionId === "root")?.projections.values
      .threadTreeArchiveDescendantCount,
    0,
  );
  assert.ok(
    archived.host.requests.some(
      (request) =>
        request.method === "codexhost/thread/catalog/read" &&
        request.params.includeArchived === true &&
        request.params.officialCursor === undefined,
    ),
  );
  const live = fixture(t);
  live.add("root");
  live.add("child");
  live.host.parents = { child: "root" };
  const liveDirect = await live.list({ sessionId: "root" });
  assert.equal(
    liveDirect.items.find((row) => row.sessionId === "root")?.projections.values
      .threadTreeArchiveDescendantCount,
    1,
  );
});

it("confirms a cached idle catalog subagent status from the Host before tree archive", async (t) => {
  const { host, add, list, sessions, call, dispatch, mutations } = fixture(t);
  add("root");
  add("member");
  const subagent = add("subagent");
  subagent.parentThreadId = "member";
  host.parents = { member: "root" };
  host.pageIds = new Set(["root", "member", "subagent"]);
  await list();
  await call("session/projections", { sessionId: "member" });
  const memberView = (
    sessions as unknown as {
      threads: {
        view(id: string): { log: { setProjection(key: string, value: unknown): void } } | undefined;
      };
    }
  ).threads.view("member");
  assert.ok(memberView);
  // The Host starts the cached subagent before its status event reaches the cached row.
  subagent.status = { type: "active" };
  memberView.log.setProjection("subagentCatalog", [
    { id: "subagent", createdAt: 1000, mode: "continuable", label: "Worker" },
  ]);
  const result = await dispatch("workspace/archiveSession", { sessionId: "root", scope: "tree" });
  assert.ok(!result.ok);
  assert.equal(result.error.code, "session/archive-partial");
  assert.deepEqual(result.error.details, {
    failedSessionIds: ["member"],
    parentArchived: true,
  });
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root"],
  );
  assert.deepEqual([...host.archivedIds], ["root"]);
});

for (const active of [true, false]) {
  it(`checks a loaded member's catalog subagent status from the Host when it is ${active ? "active" : "idle"}`, async (t) => {
    const { host, add, list, sessions, call, dispatch, mutations } = fixture(t);
    add("root");
    add("member");
    host.parents = { member: "root" };
    host.pageIds = new Set(["root", "member"]);
    await list();
    await call("session/projections", { sessionId: "member" });
    const memberView = (
      sessions as unknown as {
        threads: {
          view(
            id: string,
          ): { log: { setProjection(key: string, value: unknown): void } } | undefined;
        };
      }
    ).threads.view("member");
    assert.ok(memberView);
    const subagent = add("subagent");
    subagent.parentThreadId = "member";
    subagent.status = { type: active ? "active" : "idle" };
    memberView.log.setProjection("subagentCatalog", [
      { id: "subagent", createdAt: 1000, mode: "continuable", label: "Worker" },
    ]);
    const result = await dispatch("workspace/archiveSession", { sessionId: "root", scope: "tree" });
    if (active) {
      assert.ok(!result.ok);
      assert.equal(result.error.code, "session/archive-partial");
      assert.deepEqual(result.error.details, {
        failedSessionIds: ["member"],
        parentArchived: true,
      });
      assert.deepEqual(
        mutations().map((request) => request.params.threadId),
        ["root"],
      );
      assert.deepEqual([...host.archivedIds], ["root"]);
    } else {
      assert.ok(result.ok);
      assert.deepEqual(
        mutations().map((request) => request.params.threadId),
        ["root", "member"],
      );
      assert.deepEqual([...host.archivedIds].sort(), ["member", "root"]);
    }
  });
}

it("archives unloaded idle descendants from a paginated tree scope", async (t) => {
  const { host, add, list, call, mutations } = fixture(t);
  for (const id of ["root", "child", "grandchild"]) add(id);
  host.parents = { child: "root", grandchild: "child" };
  host.pageIds = new Set(["root"]);
  await list();
  const archived = await call<{ archivedSessionIds: string[] }>("workspace/archiveSession", {
    sessionId: "root",
    scope: "tree",
  });
  assert.deepEqual(archived.archivedSessionIds, ["child", "grandchild", "root"]);
  assert.deepEqual(
    mutations().map((request) => request.params.threadId),
    ["root", "child", "grandchild"],
  );
  assert.deepEqual([...host.archivedIds].sort(), ["child", "grandchild", "root"]);
});

it("publishes reconciled archive counts when an archive notification arrives during summary reads", async (t) => {
  const { host, add, list, events, sessions } = fixture(t);
  for (const id of ["root", "child", "grandchild"]) add(id);
  host.parents = { child: "root", grandchild: "child" };
  host.pageIds = new Set(["root"]);
  const first = await list();
  assert.equal(
    first.items.find((row) => row.sessionId === "root")?.projections.values
      .threadTreeArchiveDescendantCount,
    2,
  );
  const emitted = t.mock.method(events, "emit");
  const root = host.threads.get("root");
  assert.ok(root);
  root.name = "Renamed root";
  const waiting = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  t.after(() => release.resolve(undefined));
  let held = false;
  const name = sessions.catalog.name.bind(sessions.catalog);
  t.mock.method(sessions.catalog, "name", async (harnessId: string) => {
    if (!held) {
      held = true;
      waiting.resolve(undefined);
      await release.promise;
    }
    return name(harnessId);
  });
  const pending = list({ refresh: true });
  await waiting.promise;
  host.archivedIds.add("child");
  host.changed("child", "thread/archived");
  release.resolve(undefined);
  await pending;
  const addedRoot = emitted.mock.calls.filter(
    ({ arguments: [event, value] }) =>
      event === "api-session/added" && (value as Summary).sessionId === "root",
  );
  assert.equal(addedRoot.length, 1);
  assert.equal(
    (addedRoot[0]!.arguments[1] as Summary).projections.values.threadTreeArchiveDescendantCount,
    1,
  );
  emitted.mock.resetCalls();
  await list({ refresh: true });
  assert.equal(
    emitted.mock.calls.some(
      ({ arguments: [event, value] }) =>
        event === "api-session/added" && (value as Summary).sessionId === "root",
    ),
    false,
  );
});

it("projects the archive descendant count across archived bridges, limited pages, and discovered Forks", async (t) => {
  const bridge = fixture(t);
  for (const id of ["root", "child", "grandchild"]) bridge.add(id);
  bridge.host.parents = { child: "root", grandchild: "child" };
  bridge.host.pageIds = new Set(["root"]);
  const first = await bridge.list();
  assert.equal(
    first.items.find((row) => row.sessionId === "root")?.projections.values
      .threadTreeArchiveDescendantCount,
    2,
  );
  await bridge.call("workspace/archiveSession", { sessionId: "child", scope: "single" });
  const bridged = await bridge.list();
  assert.equal(
    bridged.items.find((row) => row.sessionId === "root")?.projections.values
      .threadTreeArchiveDescendantCount,
    1,
  );
  bridge.host.requests.length = 0;
  await bridge.call("workspace/archiveSession", { sessionId: "root", scope: "tree" });
  assert.deepEqual(
    bridge.mutations().map((request) => request.params.threadId),
    ["root", "grandchild"],
  );
  const forks = fixture(t);
  nativeCodex(forks.host);
  forks.add("root");
  const fork = forks.add("native-fork");
  fork.forkedFromId = "root";
  const pinned = forks.add("native-pinned-fork");
  pinned.forkedFromId = "root";
  forks.host.pinnedIds = [pinned.id];
  const pages = await forks.list();
  assert.equal(
    pages.items.find((row) => row.sessionId === "root")?.projections.values
      .threadTreeArchiveDescendantCount,
    1,
  );
});

it("clears a cached archived row when a paginated-out Codex descendant is restored", async (t) => {
  const { host, add, list, call } = fixture(t);
  nativeCodex(host);
  add("native-root");
  const child = add("native-child");
  host.parents = { "native-child": "native-root" };
  host.archivedIds.add("native-child");
  child.archived = true;
  host.pageIds = new Set(["native-root", "native-child"]);
  const initial = await list({ includeArchived: true });
  assert.equal(
    initial.items.find((row) => row.sessionId === "native-root")?.projections.values
      .threadTreeArchiveDescendantCount,
    0,
  );

  // The child stays cached from the archived page while the head page no longer lists it.
  host.pageIds = new Set(["native-root"]);
  await call("session/unarchive", { sessionId: "native-child" });
  const restored = await list();
  const root = restored.items.find((row) => row.sessionId === "native-root");
  assert.equal(root?.projections.values.threadTreeArchiveDescendantCount, 1);
  assert.equal(root?.projections.values.threadTreeDescendantCount, 1);
});

it("updates an existing Fork parent's archive count when a direct load discovers the Fork", async (t) => {
  const { host, add, list, call, events, sessions } = fixture(t);
  nativeCodex(host);
  add("root");
  const fork = add("native-fork");
  fork.forkedFromId = "root";
  host.pageIds = new Set(["root"]);
  const first = await list();
  assert.equal(
    first.items.find((row) => row.sessionId === "root")?.projections.values
      .threadTreeArchiveDescendantCount,
    0,
  );
  const emitted = t.mock.method(events, "emit");
  await call("session/list", { sessionId: fork.id });
  assert.ok(
    emitted.mock.calls.some(
      ({ arguments: [event, value] }) =>
        event === "api-session/added" &&
        (value as Summary).sessionId === "root" &&
        (value as Summary).projections.values.threadTreeArchiveDescendantCount === 1,
    ),
  );
  assert.ok(
    !emitted.mock.calls.some(
      ({ arguments: [event, value] }) =>
        event === "api-session/added" && (value as Summary).sessionId === fork.id,
    ),
  );
  const published = (sessions as unknown as { publishedCatalog?: Map<string, string> })
    .publishedCatalog;
  assert.equal(published?.has(fork.id) ?? false, false);
  host.pageIds = undefined;
  const refreshed = await list();
  assert.equal(
    refreshed.items.find((row) => row.sessionId === "root")?.projections.values
      .threadTreeArchiveDescendantCount,
    1,
  );
});

it("includes discovered unpinned local Codex Fork descendants in tree-scoped archives", async (t) => {
  const { host, add, list, call, mutations } = fixture(t);
  nativeCodex(host);
  add("root");
  const fork = add("native-fork");
  fork.forkedFromId = "root";
  const pinned = add("native-pinned-fork");
  pinned.forkedFromId = "root";
  host.pinnedIds = [pinned.id];
  await list();
  await call("workspace/archiveSession", { sessionId: "root", scope: "tree" });
  assert.deepEqual(
    mutations()
      .map((request) => request.params.threadId)
      .sort(),
    ["native-fork", "root"],
  );
  assert.deepEqual([...host.archivedIds].sort(), ["native-fork", "root"]);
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
  assert.deepEqual(result.error.details, {
    failedSessionIds: ["child"],
    parentArchived: true,
  });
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

it("omits the parent archive outcome when the root is restored during descendant archiving", async (t) => {
  const { host, add, workspaces, dispatch, mutations } = fixture(t);
  for (const id of ["root", "child"]) add(id);
  host.parents = { child: "root" };
  host.failures.add("child");
  const forward = host.request.bind(host);
  t.mock.method(
    host,
    "request",
    async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "thread/archive" && params.threadId === "child") {
        host.archivedIds.delete("root");
        host.changed("root", "thread/unarchived");
      }
      return forward<T>(method, params);
    },
  );
  const result = await dispatch("workspace/archiveSession", {
    sessionId: "root",
    scope: "tree",
  });
  assert.ok(!result.ok);
  assert.equal(result.error.code, "session/archive-partial");
  const details = result.error.details as Record<string, unknown>;
  assert.deepEqual(details, { failedSessionIds: ["child"] });
  assert.equal("parentArchived" in details, false);
  assert.deepEqual(
    mutations().map((entry) => entry.params.threadId),
    ["root", "child"],
  );
  assert.equal(host.archivedIds.size, 0);
  assert.ok(!workspaces.archivedSessionIds().includes("root"));
});

it("rechecks the parent archive outcome after the final refresh", async (t) => {
  const { host, add, workspaces, dispatch, mutations } = fixture(t);
  for (const id of ["root", "child"]) add(id);
  host.parents = { child: "root" };
  host.failures.add("child");
  const forward = host.request.bind(host);
  let childArchiveAttempted = false;
  let rootRestored = false;
  t.mock.method(
    host,
    "request",
    async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "thread/archive" && params.threadId === "child") childArchiveAttempted = true;
      if (method === "codexhost/thread/catalog/read" && childArchiveAttempted && !rootRestored) {
        rootRestored = true;
        host.archivedIds.delete("root");
        host.changed("root", "thread/unarchived");
      }
      return forward<T>(method, params);
    },
  );
  const result = await dispatch("workspace/archiveSession", {
    sessionId: "root",
    scope: "tree",
  });
  assert.ok(!result.ok);
  assert.equal(result.error.code, "session/archive-partial");
  const details = result.error.details as Record<string, unknown>;
  assert.deepEqual(details, { failedSessionIds: ["child"] });
  assert.equal("parentArchived" in details, false);
  assert.equal(workspaces.archivedSessionIds().includes("root"), false);
  assert.deepEqual(
    mutations().map((entry) => entry.params.threadId),
    ["root", "child"],
  );
});

it("reports a deleted parent in archive partial failures", async (t) => {
  const { host, add, dispatch } = fixture(t);
  for (const id of ["root", "child"]) add(id);
  host.parents = { child: "root" };
  host.failures.add("child");
  const request = host.request.bind(host);
  t.mock.method(
    host,
    "request",
    async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "thread/archive" && params.threadId === "root") return { deleted: true } as T;
      return request<T>(method, params);
    },
  );
  const result = await dispatch("session/archive", { sessionId: "root" });
  assert.ok(!result.ok);
  assert.equal(result.error.code, "session/archive-partial");
  assert.deepEqual(result.error.details, {
    failedSessionIds: ["child"],
    parentArchived: false,
  });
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
