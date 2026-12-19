import assert from "node:assert/strict";
import { it } from "node:test";
import {
  REMOTE_CHILDREN_PAGE_SIZE,
  REMOTE_LIST_PAGE_SIZE,
  REMOTE_WORKSPACE_HEAD_LIMIT,
  encodeRemoteChildrenCursor,
  encodeRemoteGlobalCursor,
  encodeRemoteWorkspaceCursor,
  parseRemoteListCursor,
  selectRemoteHeadPage,
  selectRemoteSlicePage,
} from "../src/remote-session-list.ts";
import {
  collectThreadTreeDescendants,
  computeThreadTreeDescendantCounts,
} from "../src/thread-tree-counts.ts";
import { RemoteSessions, remoteSessionId } from "../src/remote-sessions.ts";
import type { PeerThreadSource } from "../src/peer-thread-source.ts";
import { remoteWorkspaceId } from "../src/remote-workspaces.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "../src/transport.ts";
import { requestOf } from "../src/store.ts";

it("selects bounded remote head page while preserving priorities, workspace previews, and ancestors", () => {
  const orderedIds = Array.from({ length: 120 }, (_, i) => `s-${String(i).padStart(3, "0")}`);
  const wsMap = new Map<string, string>();
  for (let i = 0; i < orderedIds.length; i++) {
    wsMap.set(orderedIds[i]!, i < 90 ? "ws-a" : "ws-b");
  }
  const priorityIds = new Set(["s-115"]);
  const ancestors = new Map<string, string[]>([["s-115", ["s-118", "s-119"]]]);

  const head = selectRemoteHeadPage({
    orderedIds,
    priorityIds,
    workspaceIdOf: (id) => wsMap.get(id),
    ancestorsOf: (id) => ancestors.get(id) ?? [],
  });

  assert.equal(head.hasMore, true);
  assert.equal(head.nextRemoteOffset, REMOTE_LIST_PAGE_SIZE);
  // Top 50 recent globally + priority s-115 + ancestors s-118/s-119 + ws-b preview (6 items)
  assert.ok(head.ids.includes("s-000"));
  assert.ok(head.ids.includes("s-049"));
  assert.ok(head.ids.includes("s-115"));
  assert.ok(head.ids.includes("s-118"));
  assert.ok(head.ids.includes("s-119"));
  const wsBInHead = head.ids.filter((id) => wsMap.get(id) === "ws-b");
  assert.ok(wsBInHead.length >= REMOTE_WORKSPACE_HEAD_LIMIT);
  assert.ok(head.ids.length < orderedIds.length);

  // Subsequent global pages cover every remaining item from nextRemoteOffset onward.
  const page2 = selectRemoteSlicePage({
    orderedIds,
    offset: head.nextRemoteOffset,
    pageSize: REMOTE_LIST_PAGE_SIZE,
    ancestorsOf: () => [],
  });
  assert.equal(page2.ids.length, 50);
  assert.equal(page2.hasMore, true);
  assert.equal(page2.nextOffset, 100);

  const page3 = selectRemoteSlicePage({
    orderedIds,
    offset: page2.nextOffset,
    pageSize: REMOTE_LIST_PAGE_SIZE,
    ancestorsOf: () => [],
  });
  assert.equal(page3.ids.length, 20);
  assert.equal(page3.hasMore, false);
});

it("round-trips global and workspace remote cursors and ignores plain local cursors", () => {
  const globalEncoded = encodeRemoteGlobalCursor({
    includeArchived: false,
    localCursor: '{"includeArchived":false,"officialCursor":{"live":"abc"}}',
    remoteOffset: 50,
  });
  assert.deepEqual(parseRemoteListCursor(globalEncoded), {
    kind: "global",
    includeArchived: false,
    localCursor: '{"includeArchived":false,"officialCursor":{"live":"abc"}}',
    remoteOffset: 50,
  });

  const wsEncoded = encodeRemoteWorkspaceCursor({
    workspaceId: "remote-workspace:h:p",
    includeArchived: true,
    offset: 100,
  });
  assert.deepEqual(parseRemoteListCursor(wsEncoded), {
    kind: "workspace",
    workspaceId: "remote-workspace:h:p",
    includeArchived: true,
    offset: 100,
  });

  assert.equal(
    parseRemoteListCursor('{"includeArchived":false,"officialCursor":{"live":"x"}}'),
    undefined,
  );
  assert.equal(parseRemoteListCursor("not-json"), undefined);
});

it("paginates remote sessions in session/list, supports remote workspace paging, unwraps local workspace cursors, and omits defaultProjections bloat", async (t) => {
  const hostId = "remote-control:host-big";
  const rows = Array.from({ length: 130 }, (_, index) => ({
    id: `t-${String(index).padStart(3, "0")}`,
    cwd: index < 80 ? "/repo-a" : "/repo-b",
    modelProvider: "codex",
    preview: `Thread ${index}`,
    createdAt: 1000 + index,
    updatedAt: 2000 + index,
    status: { type: index === 0 ? "active" : "idle" },
    turns: [],
  }));
  const localCursorCalls: Array<{ cursor?: unknown; workspaceId?: unknown }> = [];
  const remote = new RemoteSessions(new EventHub("remote-list-test"), async (op) => {
    if (op.kind === "hosts") {
      return [
        {
          hostId,
          online: true,
          epoch: "e1",
          displayName: "Big Remote",
          projects: [
            { id: "p-a", name: "Repo A", path: "/repo-a", threadIds: [] },
            { id: "p-b", name: "Repo B", path: "/repo-b", threadIds: [] },
          ],
        },
      ];
    }
    if (op.kind === "list") return { data: rows, nextCursor: null, epoch: "e1" };
    throw new Error(`unexpected op ${op.kind}`);
  });
  t.after(() => remote.close());
  await remote.refresh();

  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  remote.install(rpc, streams);
  rpc.register("session/list", (args) => {
    const req = requestOf<{ cursor?: unknown; workspaceId?: unknown }>(args);
    localCursorCalls.push({ cursor: req.cursor, workspaceId: req.workspaceId });
    if (req.workspaceId === "local-ws-1") {
      return { items: [{ sessionId: "local-older" }], archivedSessionIds: [], nextCursor: null };
    }
    if (req.cursor === "local-c1") {
      return { items: [{ sessionId: "local-page-2" }], archivedSessionIds: [], nextCursor: null };
    }
    return { items: [{ sessionId: "local-1" }], archivedSessionIds: [], nextCursor: "local-c1" };
  });

  // 1. Head page is bounded, includes active remote t-000 + slim summaries (no defaultProjections bloat).
  const headRes = (await rpc.dispatch("session/list", { args: { request: {} } })) as {
    ok: true;
    value: {
      items: Array<{ sessionId: string; projections?: { values: Record<string, unknown> } }>;
      nextCursor: string | null;
    };
  };
  assert.equal(headRes.ok, true);
  assert.ok(headRes.value.nextCursor !== null);
  const remoteHeadItems = headRes.value.items.filter((i) => i.sessionId.startsWith("web-remote:"));
  assert.ok(remoteHeadItems.length >= REMOTE_LIST_PAGE_SIZE);
  assert.ok(remoteHeadItems.length < rows.length);
  const activeId = remoteSessionId(hostId, "t-000");
  assert.ok(remoteHeadItems.some((i) => i.sessionId === activeId));
  // Slim summary must not include heavy defaultProjections control keys.
  const sampleProj = remoteHeadItems[0]?.projections?.values ?? {};
  assert.equal("codexhostUsage" in sampleProj, false);
  assert.equal("permissions" in sampleProj, false);
  assert.equal("turnOutline" in sampleProj, false);
  assert.ok("title" in sampleProj);
  assert.ok("remoteHost" in sampleProj);

  // 2. Local workspace continuation unwraps localCursor (including wrapped args.request) and never appends remote items.
  const localWsRes = (await rpc.dispatch("session/list", {
    args: { request: { cursor: headRes.value.nextCursor, workspaceId: "local-ws-1" } },
  })) as { ok: true; value: { items: Array<{ sessionId: string }>; nextCursor: string | null } };
  assert.equal(localWsRes.ok, true);
  assert.deepEqual(
    localWsRes.value.items.map((i) => i.sessionId),
    ["local-older"],
  );
  assert.equal(localCursorCalls.at(-1)?.cursor, "local-c1");

  // 2b. Local workspace continuation also unwraps wire `_request` envelopes used by the Web client.
  const localWsWireRes = (await rpc.dispatch("session/list", {
    args: { _request: { cursor: headRes.value.nextCursor, workspaceId: "local-ws-1" } },
  })) as { ok: true; value: { items: Array<{ sessionId: string }>; nextCursor: string | null } };
  assert.equal(localWsWireRes.ok, true);
  assert.deepEqual(
    localWsWireRes.value.items.map((i) => i.sessionId),
    ["local-older"],
  );
  assert.equal(localCursorCalls.at(-1)?.cursor, "local-c1");

  // 3. Remote workspace continuation paginates only that remote workspace's entries.
  const remoteWsId = remoteWorkspaceId(hostId, "p-a");
  const wsPage1 = (await rpc.dispatch("session/list", {
    args: { request: { cursor: headRes.value.nextCursor, workspaceId: remoteWsId } },
  })) as { ok: true; value: { items: Array<{ sessionId: string }>; nextCursor: string | null } };
  assert.equal(wsPage1.ok, true);
  assert.equal(wsPage1.value.items.length, 50);
  assert.ok(wsPage1.value.nextCursor !== null);
  const wsPage2 = (await rpc.dispatch("session/list", {
    args: { request: { cursor: wsPage1.value.nextCursor, workspaceId: remoteWsId } },
  })) as { ok: true; value: { items: Array<{ sessionId: string }>; nextCursor: string | null } };
  assert.equal(wsPage2.ok, true);
  assert.equal(wsPage2.value.items.length, 30);
  assert.equal(wsPage2.value.nextCursor, null);

  // 4. Global loadMore advances both localCursor and remote pages until exhausted.
  const globalPage2 = (await rpc.dispatch("session/list", {
    args: { request: { cursor: headRes.value.nextCursor } },
  })) as { ok: true; value: { items: Array<{ sessionId: string }>; nextCursor: string | null } };
  assert.equal(globalPage2.ok, true);
  assert.ok(globalPage2.value.items.some((i) => i.sessionId === "local-page-2"));
  assert.ok(globalPage2.value.nextCursor !== null);

  const globalPage3 = (await rpc.dispatch("session/list", {
    args: { request: { cursor: globalPage2.value.nextCursor } },
  })) as { ok: true; value: { items: Array<{ sessionId: string }>; nextCursor: string | null } };
  assert.equal(globalPage3.ok, true);
  assert.equal(globalPage3.value.nextCursor, null);
});

it("computes cycle-safe visibility-aligned descendant counts excluding archived, pinned, sectioned, subagent, and hidden group subtrees", () => {
  const nodes = [
    { id: "root", parentId: null },
    { id: "child-1", parentId: "root" },
    { id: "grand-1", parentId: "child-1" },
    { id: "archived-child", parentId: "root", archived: true },
    { id: "under-archived", parentId: "archived-child" },
    { id: "pinned-child", parentId: "root", pinned: true },
    { id: "under-pinned", parentId: "pinned-child" },
    { id: "sectioned-child", parentId: "root", sectioned: true },
    { id: "under-sectioned", parentId: "sectioned-child" },
    { id: "subagent-child", parentId: "root", subagent: true },
    { id: "hidden-group", parentId: "root" },
    { id: "under-hidden-group", parentId: "hidden-group" },
    { id: "visible-in-other-group", parentId: "hidden-group" },
    { id: "cyc-a", parentId: "cyc-b" },
    { id: "cyc-b", parentId: "cyc-a" },
    { id: "cyc-child", parentId: "cyc-a" },
  ];
  const visibility = {
    hiddenGroupMemberIds: new Set(["hidden-group"]),
    visibleGroupMemberIds: new Set(["visible-in-other-group"]),
  };
  const counts = computeThreadTreeDescendantCounts(nodes, visibility);
  // root sees: child-1, grand-1, and visible-in-other-group (promoted out of hidden-group).
  assert.equal(counts.get("root"), 3);
  assert.equal(counts.get("child-1"), 1);
  // Pinned and sectioned nodes keep their own subtrees as detached roots.
  assert.equal(counts.get("pinned-child"), 1);
  assert.equal(counts.get("sectioned-child"), 1);
  // Cycle members break into roots without infinite loops while retaining non-cycle children.
  assert.equal(counts.get("cyc-a"), 1);
  assert.equal(counts.get("cyc-b"), 0);

  const descendants = collectThreadTreeDescendants(nodes, "root", visibility);
  assert.deepEqual(descendants.sort(), ["child-1", "grand-1", "visible-in-other-group"]);

  const encoded = encodeRemoteChildrenCursor({
    parentSessionId: "web-remote:abc",
    includeArchived: false,
    offset: 25,
  });
  assert.deepEqual(parseRemoteListCursor(encoded), {
    kind: "children",
    parentSessionId: "web-remote:abc",
    includeArchived: false,
    offset: 25,
  });
});

it("keeps remote head page bounded with 220 subsessions, reports authoritative threadTreeDescendantCount: 220, and paginates all remaining descendants via parentSessionId", async (t) => {
  const hostId = "remote-peer:peer-220";
  const parentThreadId = "parent-main";
  const childCount = 220;
  // Build 220 unarchived descendants (200 direct children + 20 grandchildren under child-000)
  // plus 5 archived, 2 pinned, and 1 hidden group member (with 1 nested child) that must not inflate 220.
  const rows: Array<{
    id: string;
    cwd: string;
    modelProvider: string;
    preview: string;
    createdAt: number;
    updatedAt: number;
    status: { type: "idle" | "active" };
    turns: [];
  }> = [
    {
      id: parentThreadId,
      cwd: "/srv/app",
      modelProvider: "codex",
      preview: "Main orchestrator",
      createdAt: 1000,
      updatedAt: 50_000,
      status: { type: "idle" },
      turns: [],
    },
  ];
  const parents: Record<string, string> = {};
  const harnessIds = new Map<string, string>([[parentThreadId, "codex"]]);
  const archivedIds = new Set<string>();
  const pinnedIds: string[] = [];

  for (let i = 0; i < 200; i++) {
    const id = `child-${String(i).padStart(3, "0")}`;
    rows.push({
      id,
      cwd: "/srv/app",
      modelProvider: "codex",
      preview: `Child task ${i}`,
      createdAt: 2000 + i,
      updatedAt: 40_000 - i * 10,
      status: { type: "idle" },
      turns: [],
    });
    parents[id] = parentThreadId;
    harnessIds.set(id, "codex");
  }
  for (let i = 0; i < 20; i++) {
    const id = `grand-${String(i).padStart(2, "0")}`;
    rows.push({
      id,
      cwd: "/srv/app",
      modelProvider: "codex",
      preview: `Grandchild task ${i}`,
      createdAt: 3000 + i,
      updatedAt: 30_000 - i * 10,
      status: { type: "idle" },
      turns: [],
    });
    // Attach under child-199 (far outside head page) so paging grandchildren exercises ancestor backfill.
    parents[id] = "child-199";
    harnessIds.set(id, "codex");
  }
  for (let i = 0; i < 5; i++) {
    const id = `archived-${i}`;
    rows.push({
      id,
      cwd: "/srv/app",
      modelProvider: "codex",
      preview: `Archived child ${i}`,
      createdAt: 1500 + i,
      updatedAt: 45_000 + i,
      status: { type: "idle" },
      turns: [],
    });
    parents[id] = parentThreadId;
    harnessIds.set(id, "codex");
    archivedIds.add(id);
  }
  for (let i = 0; i < 2; i++) {
    const id = `pinned-${i}`;
    rows.push({
      id,
      cwd: "/srv/app",
      modelProvider: "codex",
      preview: `Pinned child ${i}`,
      createdAt: 1600 + i,
      updatedAt: 46_000 + i,
      status: { type: "idle" },
      turns: [],
    });
    parents[id] = parentThreadId;
    harnessIds.set(id, "codex");
    pinnedIds.push(id);
  }
  rows.push(
    {
      id: "hidden-group-member",
      cwd: "/srv/app",
      modelProvider: "codex",
      preview: "Hidden group member",
      createdAt: 1700,
      updatedAt: 47_000,
      status: { type: "idle" },
      turns: [],
    },
    {
      id: "hidden-group-sub",
      cwd: "/srv/app",
      modelProvider: "codex",
      preview: "Hidden group delegated subsession",
      createdAt: 1701,
      updatedAt: 47_001,
      status: { type: "idle" },
      turns: [],
    },
  );
  parents["hidden-group-member"] = parentThreadId;
  parents["hidden-group-sub"] = "hidden-group-member";
  harnessIds.set("hidden-group-member", "codex");
  harnessIds.set("hidden-group-sub", "codex");

  const fakePeerSource = {
    generation: 1,
    catalog: {
      list: async () => [],
      cachedList: () => [],
    },
    listThreads: async () => ({
      rows,
      harnessIds,
      archivedIds,
      pinnedIds,
      parents,
      ownershipAvailable: true,
    }),
    discard: () => {},
  } as unknown as PeerThreadSource;

  const remote = new RemoteSessions(
    new EventHub("remote-220-test"),
    async (op) => {
      if (op.kind === "hosts") {
        return [
          {
            hostId,
            online: true,
            epoch: "e1",
            displayName: "Peer 220",
            projects: [{ id: "p-app", name: "App", path: "/srv/app", threadIds: [] }],
          },
        ];
      }
      throw new Error(`unexpected op ${op.kind}`);
    },
    undefined,
    { source: (id) => (id === hostId ? fakePeerSource : undefined) },
  );
  const hiddenMemberRemoteId = remoteSessionId(hostId, "hidden-group-member");
  remote.setHiddenGroupVisibilityProvider(() => ({
    hiddenIds: new Set([hiddenMemberRemoteId]),
    visibleIds: new Set(),
  }));
  t.after(() => remote.close());
  await remote.refresh();

  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  remote.install(rpc, streams);
  rpc.register("session/list", () => ({ items: [], archivedSessionIds: [], nextCursor: null }));

  // 1. Head page stays bounded and reports authoritative threadTreeDescendantCount: 220 on parent.
  const head = (await rpc.dispatch("session/list", { args: { request: {} } })) as {
    ok: true;
    value: {
      items: Array<{ sessionId: string; projections?: { values: Record<string, unknown> } }>;
      nextCursor: string | null;
    };
  };
  assert.equal(head.ok, true);
  assert.ok(head.value.nextCursor !== null);
  assert.ok(
    head.value.items.length < 80,
    `expected bounded head page (<80), got ${head.value.items.length}`,
  );
  const parentSessionId = remoteSessionId(hostId, parentThreadId);
  const parentSummary = head.value.items.find((item) => item.sessionId === parentSessionId);
  assert.ok(parentSummary);
  assert.equal(parentSummary.projections?.values.threadTreeDescendantCount, childCount);
  // The peer still supplies delegation edges for two pinned and two hidden descendants.
  assert.equal(parentSummary.projections?.values.threadTreeArchiveDescendantCount, childCount + 4);

  // 2. Paginate descendants via parentSessionId until exhausted; verify complete coverage and ancestor chain backfill.
  const collectedDescendants = new Set<string>();
  const batchCounts: number[] = [];
  let cursor: string | null | undefined = undefined;
  let pages = 0;
  let sawGrandchildWithIntermediateParent = false;
  const intermediateId = remoteSessionId(hostId, "child-199");
  const sampleGrandId = remoteSessionId(hostId, "grand-00");
  do {
    const res = (await rpc.dispatch("session/list", {
      args: {
        request: {
          parentSessionId,
          limit: REMOTE_CHILDREN_PAGE_SIZE,
          ...(cursor ? { cursor } : {}),
        },
      },
    })) as {
      ok: true;
      value: {
        items: Array<{ sessionId: string; projections?: { values: Record<string, unknown> } }>;
        nextCursor: string | null;
      };
    };
    assert.equal(res.ok, true);
    pages += 1;
    const pageIds = res.value.items.map((item) => item.sessionId);
    // No duplicates inside any single response page.
    assert.equal(new Set(pageIds).size, pageIds.length);
    if (pageIds.includes(sampleGrandId)) {
      assert.ok(
        pageIds.includes(intermediateId),
        "grandchild page must backfill intermediate ancestor child-199",
      );
      sawGrandchildWithIntermediateParent = true;
    }
    let newlyAdded = 0;
    for (const id of pageIds) {
      if (id === parentSessionId) continue;
      if (!collectedDescendants.has(id)) {
        collectedDescendants.add(id);
        newlyAdded += 1;
      }
    }
    batchCounts.push(newlyAdded);
    cursor = res.value.nextCursor;
  } while (cursor !== null && pages < 20);

  assert.equal(cursor, null);
  assert.equal(pages, Math.ceil(childCount / REMOTE_CHILDREN_PAGE_SIZE));
  assert.equal(collectedDescendants.size, childCount);
  assert.equal(sawGrandchildWithIntermediateParent, true);
  // Excluded rows never appear in paginated unarchived descendants.
  assert.equal(collectedDescendants.has(remoteSessionId(hostId, "archived-0")), false);
  assert.equal(collectedDescendants.has(remoteSessionId(hostId, "pinned-0")), false);
  assert.equal(collectedDescendants.has(hiddenMemberRemoteId), false);
  assert.equal(collectedDescendants.has(remoteSessionId(hostId, "hidden-group-sub")), false);
  assert.ok(batchCounts.every((n) => n <= REMOTE_CHILDREN_PAGE_SIZE + 1));
});

it("emits updated parent threadTreeDescendantCount when a remote child is removed on peer refresh", async (t) => {
  const hostId = "remote-peer:peer-del";
  const parentThreadId = "parent-del";
  const childThreadId = "child-del";
  let includeChild = true;

  const fakePeerSource = {
    generation: 1,
    catalog: { list: async () => [], cachedList: () => [] },
    listThreads: async () => ({
      rows: [
        {
          id: parentThreadId,
          cwd: "/srv/app",
          modelProvider: "codex",
          preview: "Parent",
          createdAt: 1000,
          updatedAt: 2000,
          status: { type: "idle" as const },
          turns: [],
        },
        ...(includeChild
          ? [
              {
                id: childThreadId,
                cwd: "/srv/app",
                modelProvider: "codex",
                preview: "Child",
                createdAt: 1001,
                updatedAt: 2001,
                status: { type: "idle" as const },
                turns: [],
              },
            ]
          : []),
      ],
      harnessIds: new Map<string, string>(
        includeChild
          ? [
              [parentThreadId, "codex"],
              [childThreadId, "codex"],
            ]
          : [[parentThreadId, "codex"]],
      ),
      archivedIds: new Set<string>(),
      pinnedIds: [],
      parents: includeChild ? { [childThreadId]: parentThreadId } : {},
      ownershipAvailable: true,
    }),
    discard: () => {},
  } as unknown as PeerThreadSource;

  const events = new EventHub("remote-del-count-test");
  const remote = new RemoteSessions(
    events,
    async (op) => {
      if (op.kind === "hosts") {
        return [
          {
            hostId,
            online: true,
            epoch: "e1",
            displayName: "Peer Del",
            projects: [{ id: "p-app", name: "App", path: "/srv/app", threadIds: [] }],
          },
        ];
      }
      throw new Error(`unexpected op ${op.kind}`);
    },
    undefined,
    { source: (id) => (id === hostId ? fakePeerSource : undefined) },
  );
  t.after(() => remote.close());
  await remote.refresh();

  const parentSessionId = remoteSessionId(hostId, parentThreadId);
  const emittedParentCounts: number[] = [];
  events.handler(
    {},
    {
      push(frame: unknown) {
        const msg = frame as {
          type?: string;
          event?: string;
          args?: Array<{ sessionId?: string; projections?: { values?: Record<string, unknown> } }>;
        };
        if (msg.type === "emit" && msg.event === "api-session/added") {
          const summary = msg.args?.[0];
          if (summary?.sessionId === parentSessionId) {
            const count = summary.projections?.values?.threadTreeDescendantCount;
            if (typeof count === "number") emittedParentCounts.push(count);
          }
        }
      },
      end() {},
      fail() {},
      onClose() {},
      inbox: undefined as never,
    },
  );

  includeChild = false;
  await remote.refresh();
  assert.deepEqual(emittedParentCounts, [0]);
});

it("avoids recomputing descendant counts per entry during offline refreshes, metadata updates, and peer resets", async (t) => {
  const hostId = "remote-peer:peer-batch";
  const childCount = 40;
  let online = true;
  let epoch = "e1";
  let displayName = "Peer Batch";

  const rows = [
    {
      id: "root",
      cwd: "/srv/app",
      modelProvider: "codex",
      preview: "Root",
      createdAt: 1000,
      updatedAt: 5000,
      status: { type: "idle" as const },
      turns: [],
    },
    ...Array.from({ length: childCount }, (_, index) => ({
      id: `child-${index}`,
      cwd: "/srv/app",
      modelProvider: "codex",
      preview: `Child ${index}`,
      createdAt: 1001 + index,
      updatedAt: 2000 + index,
      status: { type: "idle" as const },
      turns: [],
    })),
  ];
  const harnessIds = new Map(rows.map((row) => [row.id, "codex"]));
  const parents = Object.fromEntries(
    Array.from({ length: childCount }, (_, index) => [`child-${index}`, "root"]),
  );

  let onReset: ((hostId: string, epoch: string, full: boolean) => void) | undefined;
  let onConnection: ((hostId: string, online: boolean) => void) | undefined;
  const fakePeerSource = {
    generation: 1,
    catalog: { list: async () => [], cachedList: () => [] },
    listThreads: async () => ({
      rows,
      harnessIds,
      archivedIds: new Set<string>(),
      pinnedIds: [],
      parents,
      ownershipAvailable: true,
    }),
    discard: () => {},
  } as unknown as PeerThreadSource;

  const events = new EventHub("remote-batch-count-test");
  const peers = {
    source: (id: string) => (id === hostId ? fakePeerSource : undefined),
    set onReset(handler: ((hostId: string, epoch: string, full: boolean) => void) | undefined) {
      onReset = handler;
    },
    get onReset() {
      return onReset;
    },
    set onConnection(handler: ((hostId: string, online: boolean) => void) | undefined) {
      onConnection = handler;
    },
    get onConnection() {
      return onConnection;
    },
  };
  const remote = new RemoteSessions(
    events,
    async (op) => {
      if (op.kind === "hosts") {
        return [
          {
            hostId,
            online,
            epoch,
            displayName,
            projects: [{ id: "p-app", name: "App", path: "/srv/app", threadIds: [] }],
          },
        ];
      }
      throw new Error(`unexpected op ${op.kind}`);
    },
    undefined,
    peers,
  );
  t.after(() => remote.close());

  let visibilityReads = 0;
  remote.setHiddenGroupVisibilityProvider(() => {
    visibilityReads += 1;
    return { hiddenIds: new Set<string>(), visibleIds: new Set<string>() };
  });

  await remote.refresh();
  const rootSessionId = remoteSessionId(hostId, "root");
  const emitted: Array<{ sessionId: string; state?: string; count?: number }> = [];
  events.handler(
    {},
    {
      push(frame: unknown) {
        const msg = frame as {
          type?: string;
          event?: string;
          args?: Array<{
            sessionId?: string;
            projections?: {
              values?: {
                remoteHost?: { state?: string };
                threadTreeDescendantCount?: number;
              };
            };
          }>;
        };
        if (msg.type === "emit" && msg.event === "api-session/added") {
          const summary = msg.args?.[0];
          if (summary?.sessionId) {
            emitted.push({
              sessionId: summary.sessionId,
              state: summary.projections?.values?.remoteHost?.state,
              count: summary.projections?.values?.threadTreeDescendantCount,
            });
          }
        }
      },
      end() {},
      fail() {},
      onClose() {},
      inbox: undefined as never,
    },
  );

  // 1. Metadata update across all cached entries should compute descendant counts once, not N times
  //    (plus the two before/after passes from the online peer catalog refresh).
  visibilityReads = 0;
  emitted.length = 0;
  displayName = "Peer Batch Renamed";
  await remote.refresh();
  assert.equal(
    visibilityReads,
    3,
    `expected 3 descendant-count passes (1 metadata + 2 catalog refresh), got ${visibilityReads}`,
  );
  assert.equal(emitted.length, rows.length);

  // 2. Peer transition to offline should compute descendant counts once for the whole host.
  visibilityReads = 0;
  emitted.length = 0;
  online = false;
  await remote.refresh();
  assert.equal(
    visibilityReads,
    1,
    `expected 1 descendant-count pass on initial offline transition, got ${visibilityReads}`,
  );
  assert.equal(emitted.length, rows.length);
  const rootOffline = emitted.find((item) => item.sessionId === rootSessionId);
  assert.deepEqual(rootOffline, {
    sessionId: rootSessionId,
    state: "disconnected",
    count: childCount,
  });

  // 3. Repeated refreshes and connection-offline callbacks while already offline should do zero tree rebuilds.
  visibilityReads = 0;
  emitted.length = 0;
  await remote.refresh();
  await remote.refresh();
  onConnection?.(hostId, false);
  assert.equal(
    visibilityReads,
    0,
    `expected 0 descendant-count passes when entries are already offline, got ${visibilityReads}`,
  );
  assert.equal(emitted.length, 0);

  // 4. Epoch reset across all entries should compute before/after counts at most twice, not 2*N times.
  visibilityReads = 0;
  emitted.length = 0;
  epoch = "e2";
  onReset?.(hostId, "e2", true);
  assert.ok(
    visibilityReads <= 2,
    `expected at most 2 descendant-count passes on peer epoch reset, got ${visibilityReads}`,
  );
  const rootReset = emitted.find((item) => item.sessionId === rootSessionId);
  assert.equal(rootReset?.count, 0);
});
