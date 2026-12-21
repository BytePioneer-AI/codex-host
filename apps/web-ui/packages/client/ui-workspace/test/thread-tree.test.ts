import assert from "node:assert/strict";
import { it } from "node:test";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import {
  buildThreadTree,
  effectiveThreadDescendantCount,
  indexThreadForest,
  shiftThreadTreeDepth,
  THREAD_CHILDREN_INITIAL_LIMIT,
  THREAD_CHILDREN_PAGE_SIZE,
  threadChildrenMoreInfo,
  threadChildrenOverflowKey,
  threadTreeRowKeyPrefix,
  threadChildrenWindow,
  unloadedThreadDescendantCount,
  visibleThreadRowKeys,
  visibleThreadRows,
} from "../src/client/thread-tree.ts";
import {
  deriveFlat,
  deriveGroups,
  deriveSearchResults,
  deriveThreadForest,
  orderByRecency,
  reconcileManualOrder,
  sessionDragOrder,
  threadTreeParentOf,
  type SessionRowState,
} from "../src/client/tree.ts";
import { threadTreeOrderSource, workspaceTreeMembers } from "../src/client/thread-tree-order.ts";
import {
  archiveCandidates,
  archiveCompletionNotice,
  archiveDescendantTotal,
  archiveParentOutcome,
  archivePartialFailureCount,
  archiveScopeFor,
  deleteCandidates,
  isLocalThreadTreeMember,
  runningSubagentsInThreadSubtree,
  runningThreadSubtree,
} from "../src/client/thread-tree-catalog.ts";
import { sidebarWindow } from "../src/client/rows/sidebar-window.ts";
import {
  collectGroupShownMemberIds,
  resolveGroupMemberNodes,
} from "../src/client/rows/group-member-tree.ts";
import { createWorkspaceViewStore } from "../src/client/stores.ts";
import { pinOrderAccounts, pinOrderSource } from "../src/client/pin-order.ts";

const id = SessionId;
function row(key: string, parent: string | null = null, updatedAt = 1): SessionSummary {
  return {
    id: id(key),
    title: key,
    displayTitle: key,
    running: false,
    blank: false,
    retainedBy: {},
    updatedAt,
    projectionValues: { threadTreeParent: parent, threadReference: { hostId: "local" } },
  };
}
function catalog(...rows: SessionSummary[]): SessionListState {
  return {
    ids: rows.map((row) => row.id),
    byId: Object.fromEntries(rows.map((row) => [row.id, row])),
    phase: "ready",
    projectionsBySession: {},
  };
}
function workspace(key: string, ...ids: string[]): WorkspaceView {
  return {
    workspaceId: key as WorkspaceView["workspaceId"],
    path: `/${key}`,
    title: key,
    sessionIds: ids.map(id),
    createdAt: "2026-01-01",
    updatedAt: "2026-01-01",
  };
}
const state: SessionRowState = {
  pinnedSessionIds: [],
  archivedSessionIds: [],
  archivedFilter: "default",
};

it("shows project history in Recents once its workspace is removed", () => {
  const list = {
    ...catalog(row("removed-project-history"), row("remaining-project-history"), row("recent")),
    workspaceOnlyIds: [id("removed-project-history"), id("remaining-project-history")],
  };
  const removed = workspace("removed", "removed-project-history");
  const remaining = workspace("remaining", "remaining-project-history");
  const rowsByGroup = (workspaces: WorkspaceView[]) =>
    deriveGroups(list, workspaces, state, new Map(), {
      expandedGroups: ["removed", "remaining", ""],
    }).map((group) => [group.key, group.sessions.map((session) => session.id)]);

  assert.deepEqual(rowsByGroup([removed, remaining]), [
    ["removed", ["removed-project-history"]],
    ["remaining", ["remaining-project-history"]],
    ["", ["recent"]],
  ]);
  assert.deepEqual(rowsByGroup([remaining]), [
    ["remaining", ["remaining-project-history"]],
    ["", ["recent", "removed-project-history"]],
  ]);
});

it("builds a three-layer tree with descendant IDs, depth, recency and all activity kinds", () => {
  const source = [
    { id: "a", parent: null, updatedAt: 1, running: false, completed: false },
    { id: "b", parent: "a", updatedAt: 3, running: true, completed: false },
    {
      id: "c",
      parent: "b",
      updatedAt: 10,
      running: true,
      pendingInteraction: "approval",
      completed: true,
    },
  ];
  // Repeated catalog entries must not inflate either descendants or activity.
  source.push({ id: "b", parent: "a", updatedAt: 3, running: true, completed: false });
  const before = structuredClone(source);
  const roots = buildThreadTree(source, (row) => row.parent);
  assert.equal(roots.length, 1);
  const root = roots[0];
  assert.ok(root);
  assert.deepEqual(root.tree.descendantIds, ["b", "c"]);
  assert.equal(root.tree.descendantCount, 2);
  assert.equal(root.tree.updatedAt, 10);
  assert.deepEqual(root.tree.activity, {
    running: 2,
    pendingInteraction: 1,
    completed: 1,
  });
  assert.equal(root.tree.children[0]?.tree.depth, 1);
  assert.equal(root.tree.children[0]?.tree.children[0]?.tree.depth, 2);
  assert.deepEqual(source, before);
});

it("promotes orphans, invisible parents, self-links and every cycle member without losing rows", () => {
  const list = catalog(
    row("a", "b"),
    row("b", "a"),
    row("c", "a"),
    row("self", "self"),
    row("orphan", "missing"),
  );
  const roots = deriveFlat(list, list.ids, state, new Map());
  assert.deepEqual(
    roots.map((node) => node.id),
    ["a", "b", "self", "orphan"],
  );
  assert.deepEqual(roots[0]?.tree?.descendantIds, ["c"]);
  assert.deepEqual(
    visibleThreadRows(roots, { a: true })
      .map((node) => node.id)
      .sort(),
    list.ids.toSorted(),
  );
  for (const parent of [
    { ...row("p"), blank: true },
    { ...row("p"), origin: "subagent" as const },
  ]) {
    const hidden = catalog(parent, row("child", "p"));
    assert.deepEqual(
      deriveFlat(hidden, hidden.ids, state, new Map()).map((node) => node.id),
      ["child"],
    );
  }
  const archived = catalog(row("p"), row("child", "p"));
  assert.deepEqual(
    deriveFlat(archived, archived.ids, { ...state, archivedSessionIds: [id("p")] }, new Map()).map(
      (node) => node.id,
    ),
    ["child"],
  );
});

it("places a promoted child's subtree in pins using Host parents, outside the original parent's group", () => {
  const list = catalog(row("a", null, 1), row("b", null, 2), row("c", "b", 10));
  const rowState = { ...state, pinnedSessionIds: [id("b")] };
  const groups = deriveGroups(
    list,
    [workspace("x", "a"), workspace("y", "b", "c")],
    rowState,
    new Map(),
    { expandedGroups: ["x", "y"], excludePinned: true },
  );
  assert.deepEqual(
    groups[0]?.sessions.map((node) => node.id),
    ["a"],
  );
  assert.equal(groups[1]?.sessions.length, 0);
  assert.deepEqual(groups[0]?.sessions[0]?.tree?.descendantIds, []);
  assert.equal(groups[0]?.sessions[0]?.tree?.updatedAt, 1);
  const pins = deriveFlat(list, rowState.pinnedSessionIds, rowState, new Map());
  assert.equal(pins[0]?.pinned, true);
  assert.deepEqual(pins[0]?.tree?.descendantIds, ["c"]);
  assert.equal(pins[0]?.tree?.updatedAt, 10);
  assert.deepEqual(pinOrderSource([workspace("y", "b", "c")], list, rowState).members.y, ["b"]);
  assert.deepEqual(rowState.pinnedSessionIds, ["b"]);
});

it("dates a group by its newest ordinary Thread, including delegated children and pinned rows", () => {
  const list = catalog(
    row("a", null, 10),
    row("a-child", "a", 100),
    row("b", null, 50),
    row("p", null, 70),
  );
  const rowState = { ...state, pinnedSessionIds: [id("p")] };
  const groups = deriveGroups(
    list,
    [workspace("A", "a", "a-child"), workspace("B", "b"), workspace("P", "p"), workspace("none")],
    rowState,
    new Map(),
    { expandedGroups: [], excludePinned: true },
  );
  assert.deepEqual(
    groups
      .filter((group) => group.workspaceId !== undefined)
      .map((group) => [group.key, group.lastActivityAt]),
    [
      ["A", 100],
      ["B", 50],
      ["P", 70],
      ["none", undefined],
    ],
  );
});

it("pins a whole subtree once, outside ordinary workspace and flat roots", () => {
  const list = catalog(row("a"), row("b", "a"), row("other"));
  const rowState = { ...state, pinnedSessionIds: [id("a")] };
  const pins = deriveFlat(list, rowState.pinnedSessionIds, rowState, new Map());
  assert.equal(pins[0]?.pinned, true);
  assert.deepEqual(pins[0]?.tree?.descendantIds, ["b"]);
  const groups = deriveGroups(list, [workspace("x", "a", "b", "other")], rowState, new Map(), {
    expandedGroups: ["x"],
    excludePinned: true,
  });
  assert.deepEqual(
    groups[0]?.sessions.map((node) => node.id),
    ["other"],
  );
});

it("keeps pinned sessions in Recents and non-floating flat lists by recency while preserving workspace, custom-section, archive, and unpin rules", () => {
  const list = catalog(
    row("newest", null, 500),
    row("pinned-mid", null, 300),
    row("sectioned", null, 450),
    row("archived", null, 400),
    row("pinned-old", null, 100),
    row("older", null, 200),
  );
  const workspaces = [
    workspace("ws", "newest", "pinned-mid", "sectioned", "archived", "pinned-old", "older"),
  ];
  const rowState: SessionRowState = {
    pinnedSessionIds: [id("pinned-old"), id("pinned-mid")],
    sectionedSessionIds: new Set([id("sectioned")]),
    archivedSessionIds: [id("archived")],
    archivedFilter: "default",
  };

  // Pinned section keeps pinned sessions in pin order.
  const pins = deriveFlat(list, rowState.pinnedSessionIds, rowState, new Map()).filter(
    (node) => node.pinned,
  );
  assert.deepEqual(
    pins.map((node) => node.id),
    ["pinned-old", "pinned-mid"],
  );

  // Workspace group still excludes pinned, sectioned, and archived rows;
  // Recents keeps pinned rows strictly by recency while excluding sectioned and archived rows.
  const groups = deriveGroups(list, workspaces, rowState, new Map(), {
    expandedGroups: ["ws", ""],
    excludePinned: true,
  });
  assert.deepEqual(
    groups.find((group) => group.key === "ws")?.sessions.map((node) => node.id),
    ["newest", "older"],
  );
  assert.deepEqual(
    groups.find((group) => group.key === "")?.sessions.map((node) => node.id),
    ["newest", "pinned-mid", "older", "pinned-old"],
  );

  // Flat list without pinned fronting matches Recents chronological order and excludes sectioned rows.
  const chronologicalIds = orderByRecency(list.ids, list.byId);
  const flatRows = deriveFlat(list, chronologicalIds, rowState, new Map(), undefined, {
    floatPinned: false,
  }).filter((node) => !rowState.sectionedSessionIds?.has(node.id));
  assert.deepEqual(
    flatRows.map((node) => node.id),
    ["newest", "pinned-mid", "older", "pinned-old"],
  );

  // Unpinning removes from Pinned, restores to its Workspace group, and keeps its Recents slot unchanged.
  const unpinnedState: SessionRowState = {
    ...rowState,
    pinnedSessionIds: [id("pinned-old")],
  };
  const afterUnpinGroups = deriveGroups(list, workspaces, unpinnedState, new Map(), {
    expandedGroups: ["ws", ""],
    excludePinned: true,
  });
  assert.deepEqual(
    afterUnpinGroups.find((group) => group.key === "ws")?.sessions.map((node) => node.id),
    ["newest", "pinned-mid", "older"],
  );
  assert.deepEqual(
    afterUnpinGroups.find((group) => group.key === "")?.sessions.map((node) => node.id),
    ["newest", "pinned-mid", "older", "pinned-old"],
  );
});

it("reports a folded Workspace's activity at every Thread depth, without archived Threads", () => {
  const running = (key: string, parent: string | null = null) => ({
    ...row(key, parent),
    running: true,
  });
  const list = catalog(
    row("a"),
    running("b", "a"),
    row("subChild", "a"),
    row("subRoot"),
    running("c"),
    running("gone"),
    row("idle"),
    { ...running("native-1"), origin: "subagent" },
    { ...running("native-2"), origin: "subagent" },
  );
  const subagentProjection = (nativeKey: string) => ({
    state: "ready" as const,
    error: null,
    values: {
      subagentCatalog: [
        { id: id(nativeKey), mode: "unknown" as const, createdAt: 1, label: "Worker" },
      ],
    },
  });
  list.projectionsBySession = {
    [id("subChild")]: subagentProjection("native-1"),
    [id("subRoot")]: subagentProjection("native-2"),
  };
  const rowState = { ...state, archivedSessionIds: [id("gone")], archivedFilter: "show" as const };
  const groups = deriveGroups(
    list,
    [workspace("busy", "a", "b", "subChild", "subRoot", "c", "gone"), workspace("quiet", "idle")],
    rowState,
    new Map(),
    { expandedGroups: [] },
  );
  assert.deepEqual(
    groups.map((group) => [group.key, group.sessions.length, group.activity]),
    [
      ["busy", 0, { running: 4, pendingInteraction: 0, completed: 0 }],
      ["quiet", 0, { running: 0, pendingInteraction: 0, completed: 0 }],
      // Recents lists every Thread again.
      ["", 0, { running: 4, pendingInteraction: 0, completed: 0 }],
    ],
  );
});

it("also shows a tree, once, in the Workspace of a child whose root lives elsewhere", () => {
  const list = catalog(
    row("root", null, 1),
    row("child", "root", 5),
    row("grandchild", "child", 6),
    row("other", null, 2),
  );
  const order = threadTreeOrderSource(list, state);
  const own = workspaceTreeMembers([id("root")], order);
  const elsewhere = workspaceTreeMembers([id("child"), id("grandchild"), id("other")], order);
  assert.deepEqual(own.memberIds, ["root"]);
  assert.equal(own.linkedRootIds.size, 0);
  assert.deepEqual(elsewhere.memberIds, ["root", "other"]);
  assert.deepEqual([...elsewhere.linkedRootIds], ["root"]);
  // A tree that stays in one Workspace keeps its single root row there.
  assert.deepEqual(workspaceTreeMembers([id("root"), id("child")], order).memberIds, ["root"]);
  const groups = deriveGroups(
    list,
    [workspace("x", ...own.memberIds), workspace("y", ...elsewhere.memberIds)],
    state,
    new Map(),
    { expandedGroups: ["x", "y"] },
  );
  assert.deepEqual(
    groups[1]?.sessions.map((node) => node.id),
    ["root", "other"],
  );
  for (const group of groups.slice(0, 2))
    assert.deepEqual(group.sessions[0]?.tree?.descendantIds, ["child", "grandchild"]);

  const sectioned = { ...state, sectionedSessionIds: new Set([id("root")]) };
  const ordinaryGroups = deriveGroups(
    list,
    [workspace("x", ...own.memberIds), workspace("y", ...elsewhere.memberIds)],
    sectioned,
    new Map(),
    { expandedGroups: ["x", "y"], excludePinned: true },
  );
  assert.deepEqual(ordinaryGroups.find((group) => group.key === "x")?.sessions, []);
  assert.deepEqual(
    ordinaryGroups.find((group) => group.key === "y")?.sessions.map((node) => node.id),
    ["other"],
  );
  assert.deepEqual(deriveFlat(list, [id("root")], sectioned, new Map())[0]?.tree?.descendantIds, [
    "child",
    "grandchild",
  ]);
});

it("keeps a linked root's manual slot when an unrelated Thread is pinned", () => {
  const list = catalog(row("p", null, 1), row("c", "p", 5), row("x", null, 3), row("y", null, 2));
  const workspaces = [workspace("a", "p", "y"), workspace("b", "c", "x")];
  const view = createWorkspaceViewStore().create();
  view.actions.setSessionOrder(
    "b",
    [id("p"), id("x")],
    {},
    pinOrderSource(workspaces, list, state),
  );
  const pinned = { ...state, pinnedSessionIds: [id("y")] };
  view.actions.pinSessionOrder(
    id("y"),
    pinOrderAccounts(workspaces, id("y")),
    pinOrderSource(workspaces, list, pinned),
  );
  assert.deepEqual(view.getSnapshot().sessionOrderByAccount.b, ["p", "x"]);
  assert.deepEqual(view.getSnapshot().sessionOrderByAccount.a?.[0], "y");
});

it("uses subtree recency for roots but own recency for children, and reconciles only root manual slots", () => {
  const list = catalog(
    row("a", null, 1),
    row("b", "a", 5),
    row("c", "a", 7),
    row("grandchild", "b", 100),
    row("z", null, 10),
  );
  const order = threadTreeOrderSource(list, state);
  const members = list.ids.filter((id) => order.rootIds.has(id));
  assert.deepEqual(members, ["a", "z"]);
  assert.deepEqual(orderByRecency(members, order.summaries), ["a", "z"]);
  const manual = reconcileManualOrder(members, ["b", "z", "c", "a"], order.summaries, state);
  assert.deepEqual(manual, ["z", "a"]);
  const roots = deriveFlat(list, manual, state, new Map());
  assert.deepEqual(
    roots[1]?.tree?.children.map((node) => node.id),
    ["c", "b"],
  );
  const recent = deriveGroups(list, [], state, new Map(), { expandedGroups: [""] });
  assert.deepEqual(
    recent[0]?.sessions.map((node) => node.id),
    ["a", "z"],
  );
});

it("keeps roots outside the window for running, pending or selected descendants, but not unread completion alone", () => {
  const list = catalog(...Array.from({ length: 8 }, (_, i) => row(`root${i}`)), {
    ...row("running", "root7"),
    running: true,
  });
  let roots = deriveFlat(list, list.ids, state, new Map());
  assert.deepEqual(
    sidebarWindow(roots, 2).rows.map((node) => node.id),
    ["root0", "root1", "root7"],
  );
  list.byId[id("running")] = row("running", "root7");
  roots = deriveFlat(
    list,
    list.ids,
    state,
    new Map([
      [
        id("running"),
        {
          running: false,
          completionUnread: true,
          pendingInteraction: { kind: "question", key: "q", sessionId: id("running") },
        },
      ],
    ]),
  );
  assert.equal(roots.at(-1)?.tree?.activity.pendingInteraction, 1);
  assert.equal(sidebarWindow(roots, 2).rows.at(-1)?.id, "root7");
  roots = deriveFlat(
    list,
    list.ids,
    state,
    new Map([
      [id("running"), { running: false, completionUnread: true, pendingInteraction: undefined }],
    ]),
  );
  assert.equal(roots.at(-1)?.tree?.activity.completed, 1);
  assert.equal(sidebarWindow(roots, 2, "running").rows.at(-1)?.id, "root7");
  assert.equal(sidebarWindow(roots, 2, undefined, "running").rows.at(-1)?.id, "root7");
  assert.equal(sidebarWindow(roots, 2).rows.length, 2);
});

it("retains arbitrary depth with explicit expansion", () => {
  const list = catalog(...Array.from({ length: 12 }, (_, i) => row(`${i}`, i ? `${i - 1}` : null)));
  const roots = deriveFlat(list, list.ids, state, new Map());
  assert.equal(visibleThreadRows(roots, {}).length, 1);
  const expansion = Object.fromEntries(list.ids.map((id) => [id, true]));
  const visible = visibleThreadRows(roots, expansion);
  assert.equal(visible.length, 12);
  assert.equal(visible.at(-1)?.tree?.depth, 11);
});

it("builds same-peer trees, keeps cross-host relations flat, and excludes desktop remote rows without tree lineage", () => {
  const peerRow = (
    key: string,
    hostId: string,
    parent: string | null | undefined,
    updatedAt = 1,
  ): SessionSummary => ({
    ...row(key, null, updatedAt),
    projectionValues: {
      remoteHost: { hostId, displayName: hostId, state: "connected" },
      threadReference: { hostId, threadId: key },
      ...(parent === undefined ? {} : { threadTreeParent: parent }),
    },
  });

  // Same-peer parent/child forms a tree and enters archive candidates.
  const peerParent = peerRow("peer-a", "remote-peer:p1", null, 1);
  const peerChild = peerRow("peer-b", "remote-peer:p1", "peer-a", 5);
  const peerGrandchild = peerRow("peer-c", "remote-peer:p1", "peer-b", 9);
  const samePeer = catalog(peerParent, peerChild, peerGrandchild);
  assert.equal(threadTreeParentOf(peerChild, samePeer), "peer-a");
  assert.equal(isLocalThreadTreeMember(peerParent), true);
  assert.equal(isLocalThreadTreeMember(peerChild), true);
  const peerRoots = deriveFlat(samePeer, samePeer.ids, state, new Map());
  assert.deepEqual(
    peerRoots.map((node) => node.id),
    ["peer-a"],
  );
  assert.deepEqual(peerRoots[0]?.tree?.descendantIds, ["peer-b", "peer-c"]);
  assert.deepEqual(
    archiveCandidates(samePeer, id("peer-a"), new Set())
      .map((item) => item.id)
      .sort(),
    ["peer-b", "peer-c"],
  );

  // Missing parent returns null.
  const orphanPeerChild = peerRow("peer-orphan", "remote-peer:p1", "missing-parent");
  assert.equal(threadTreeParentOf(orphanPeerChild, catalog(orphanPeerChild)), null);

  // Cross-host parents (peer -> local, local -> peer, peer2 -> peer1) all resolve to null.
  const peerPointingLocal = peerRow("peer-to-local", "remote-peer:p1", "a");
  const localPointingPeer = row("local-to-peer", "peer-a");
  const otherPeerPointingPeer1 = peerRow("peer2-to-peer1", "remote-peer:p2", "peer-a");
  const crossHost = catalog(
    row("a"),
    peerParent,
    peerPointingLocal,
    localPointingPeer,
    otherPeerPointingPeer1,
  );
  assert.equal(threadTreeParentOf(peerPointingLocal, crossHost), null);
  assert.equal(threadTreeParentOf(localPointingPeer, crossHost), null);
  assert.equal(threadTreeParentOf(otherPeerPointingPeer1, crossHost), null);
  assert.deepEqual(
    deriveFlat(crossHost, crossHost.ids, state, new Map()).map((node) => node.id),
    ["a", "peer-a", "peer-to-local", "local-to-peer", "peer2-to-peer1"],
  );

  // Desktop remote rows omit threadTreeParent projection and stay out of the tree.
  const desktopRemote = peerRow("desktop-remote", "desktop-host-1", undefined);
  assert.equal(isLocalThreadTreeMember(desktopRemote), false);
  assert.equal(threadTreeParentOf(desktopRemote, catalog(row("a"), desktopRemote)), null);
});

it("keeps search flat and supplies the display-parent title without using native lineage", () => {
  const list = catalog(row("parent"), { ...row("match", "parent"), parentId: id("unrelated") });
  const result = deriveSearchResults(
    list,
    [],
    "match",
    [],
    "default",
    new Map(),
    { items: [], hasMore: false },
    10,
  );
  assert.deepEqual(
    result.items.map((node) => [node.id, node.parentTitle]),
    [["match", "parent"]],
  );
});

it("lists running threads at every descendant level for archive confirmation", () => {
  const list = catalog(
    row("a"),
    { ...row("b", "a"), running: true },
    { ...row("c", "b"), running: true },
    { ...row("unrelated"), running: true },
  );
  assert.deepEqual(
    runningThreadSubtree(list, "a").map((row) => row.id),
    ["b", "c"],
  );
  assert.deepEqual(
    runningThreadSubtree(list, "c").map((row) => row.id),
    ["c"],
  );
});

it("preserves native Subagent confirmation lines across the whole display subtree", () => {
  const list = catalog(row("a"), row("b", "a"), {
    ...row("native"),
    origin: "subagent",
    running: true,
  });
  const snapshot = {
    state: "ready" as const,
    error: null,
    values: {
      subagentCatalog: [
        { id: id("native"), mode: "unknown" as const, createdAt: 1, label: "Worker" },
      ],
    },
  };
  list.projectionsBySession = { [id("b")]: snapshot };
  assert.deepEqual(runningSubagentsInThreadSubtree(list, "a"), [{ id: "native", label: "Worker" }]);
});

it("keeps hidden and undiscovered order slots without letting visible children into manual accounts", () => {
  const list = catalog(row("a"), row("child", "a"), row("archive"));
  const onlyArchived = {
    ...state,
    archivedSessionIds: [id("archive")],
    archivedFilter: "only" as const,
  };
  const archiveOrder = threadTreeOrderSource(list, onlyArchived);
  assert.ok(archiveOrder.rootIds.has(id("a")));
  const source = pinOrderSource([workspace("x", "a", "child", "unloaded")], list, state);
  assert.deepEqual(source.members.x, ["a", "unloaded"]);
});

it("defaults Thread folds to collapsed and keeps Thread and Workspace folds independent", () => {
  const view = createWorkspaceViewStore().create();
  assert.deepEqual(view.getSnapshot().threadExpansion, {});
  view.actions.setThreadsExpanded(["a", "b"], true);
  view.actions.setGroupExpanded("a", false);
  assert.equal(view.getSnapshot().threadExpansion?.a, true);
  view.actions.setThreadsExpanded(["a"], false);
  assert.equal(view.getSnapshot().threadExpansion?.a, false);
  assert.equal(view.getSnapshot().threadExpansion?.b, true);
});

it("captures all unarchived local descendants when the tree is collapsed or search only shows the parent", () => {
  const fork = row("fork");
  const pinnedFork = row("pinned-fork");
  const remote = row("remote", "root");
  const list = catalog(
    row("root"),
    row("fold", "root"),
    row("hidden", "fold"),
    row("archived", "root"),
    { ...fork, projectionValues: { ...fork.projectionValues, archiveForkParent: "fold" } },
    row("fork-child", "fork"),
    {
      ...pinnedFork,
      projectionValues: { ...pinnedFork.projectionValues, archiveForkParent: null },
    },
    row("pinned-fork-child", "pinned-fork"),
    row("pinned-delegation"),
    row("pinned-delegation-child", "pinned-delegation"),
    { ...row("subagent", "root"), origin: "subagent" },
    {
      ...remote,
      projectionValues: {
        ...remote.projectionValues,
        remoteHost: { hostId: "other", displayName: "Other", state: "ready" },
        threadReference: { hostId: "other" },
      },
    },
  );
  const rowState = {
    ...state,
    pinnedSessionIds: [id("pinned-fork"), id("pinned-delegation")],
    archivedSessionIds: [id("archived")],
    sectionedSessionIds: new Set([id("fork")]),
  };
  const collapsed = visibleThreadRows(deriveFlat(list, list.ids, rowState, new Map()), {});
  assert.ok(!collapsed.some((node) => node.id === id("hidden")));
  const search = deriveSearchResults(
    list,
    [],
    "root",
    rowState.archivedSessionIds,
    "default",
    new Map(),
    { items: [], hasMore: false },
    10,
  );
  assert.deepEqual(
    search.items.map((node) => node.id),
    [id("root")],
  );
  const [parent] = search.items;
  assert.ok(parent);
  const selection = archiveCandidates(list, parent.id, new Set(rowState.archivedSessionIds));
  assert.deepEqual(
    selection.map(({ id, title }) => [id, title]).sort(),
    ["fold", "fork", "fork-child", "hidden"].map((key) => [id(key), key]),
  );
});

it("matches full derivation when reusing precomputed forest and order sources, and short-circuits empty deriveFlat", () => {
  const list = catalog(row("root", null, 5), row("child", "root", 10), row("solo", null, 3));
  const workspaces = [workspace("ws", "root", "child", "solo")];
  const forest = deriveThreadForest(list, state, new Map());
  const roots = new Map(forest.map((node) => [node.id, node]));

  assert.deepEqual(deriveFlat(list, [], state, new Map()), []);
  assert.deepEqual(
    deriveFlat(list, list.ids, state, new Map(), roots),
    deriveFlat(list, list.ids, state, new Map()),
  );
  assert.deepEqual(
    deriveGroups(list, workspaces, state, new Map(), { expandedGroups: ["ws"] }, roots),
    deriveGroups(list, workspaces, state, new Map(), { expandedGroups: ["ws"] }),
  );
  const precomputedOrder = threadTreeOrderSource(list, state, forest);
  assert.deepEqual(precomputedOrder, threadTreeOrderSource(list, state));
  assert.deepEqual(
    pinOrderSource(workspaces, list, state, precomputedOrder),
    pinOrderSource(workspaces, list, state),
  );
});

it("prefers the authoritative archive count and falls back to the sidebar count", () => {
  const projections = (values: Record<string, unknown>) => ({
    ...row("root"),
    projectionValues: { threadTreeParent: null, ...values },
  });
  // The archive projection matches the cascade reachability, even if sidebar counts differ.
  assert.equal(
    archiveDescendantTotal(
      projections({ threadTreeArchiveDescendantCount: 5, threadTreeDescendantCount: 9 }),
      2,
    ),
    5,
  );
  assert.equal(
    archiveDescendantTotal(
      projections({ threadTreeArchiveDescendantCount: 0, threadTreeDescendantCount: 9 }),
      2,
    ),
    0,
  );
  assert.equal(
    archiveDescendantTotal(projections({ threadTreeArchiveDescendantCount: 3.7 }), 0),
    3,
  );
  // Without the archive projection (old Host / remote Peer), keep the loaded/sidebar fallback.
  assert.equal(archiveDescendantTotal(projections({ threadTreeDescendantCount: 12 }), 0), 12);
  assert.equal(archiveDescendantTotal(projections({ threadTreeDescendantCount: 12 }), 14), 14);
  assert.equal(archiveDescendantTotal(undefined, 2), 2);
  for (const raw of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(
      archiveDescendantTotal(
        projections({ threadTreeArchiveDescendantCount: raw, threadTreeDescendantCount: 7 }),
        0,
      ),
      7,
    );
    assert.equal(archiveDescendantTotal(projections({ threadTreeDescendantCount: raw }), 0), 0);
  }
  assert.equal(archiveScopeFor(true), "tree");
  assert.equal(archiveScopeFor(false), "single");
});

it("reports a restored or deleted archive parent without undo, and an archived one with undo", () => {
  assert.deepEqual(
    archiveCompletionNotice(id("root"), "deleted", { stopActivity: false, failedChildren: 2 }),
    { kind: "deleted", failedChildren: 2 },
  );
  assert.deepEqual(
    archiveCompletionNotice(id("root"), "deleted", { stopActivity: true, failedChildren: 0 }),
    { kind: "deleted" },
  );
  assert.deepEqual(
    archiveCompletionNotice(id("root"), "restored", { stopActivity: false, failedChildren: 1 }),
    { kind: "restored", failedChildren: 1 },
  );
  assert.deepEqual(
    archiveCompletionNotice(id("root"), "restored", { stopActivity: true, failedChildren: 0 }),
    { kind: "restored" },
  );
  assert.deepEqual(
    archiveCompletionNotice(id("root"), "archived", { stopActivity: false, failedChildren: 1 }),
    { kind: "archived", sessionId: id("root"), failedChildren: 1 },
  );
  assert.deepEqual(
    archiveCompletionNotice(id("root"), "archived", { stopActivity: true, failedChildren: 0 }),
    { kind: "stoppedAndArchived", sessionId: id("root"), failedChildren: 0 },
  );
});

it("counts failed descendants only for an archive partial failure", () => {
  const partial = Object.assign(new Error("partial"), {
    name: "WorkspaceArchiveError",
    rpcError: { code: "session/archive-partial", details: { failedSessionIds: ["a", "b"] } },
  });
  assert.equal(archivePartialFailureCount(partial), 2);
  const noDetails = Object.assign(new Error("partial"), {
    name: "WorkspaceArchiveError",
    rpcError: { code: "session/archive-partial", details: {} },
  });
  assert.equal(archivePartialFailureCount(noDetails), 0);
  const active = Object.assign(new Error("active"), {
    name: "WorkspaceArchiveError",
    rpcError: { code: "workspace/session-active", details: { activity: [] } },
  });
  assert.equal(archivePartialFailureCount(active), undefined);
  assert.equal(archivePartialFailureCount(new Error("other")), undefined);
});

/** A `session/archive-partial` rejection carrying `details`. */
function partialRejection(details: unknown): Error {
  return Object.assign(new Error("partial"), {
    name: "WorkspaceArchiveError",
    rpcError: { code: "session/archive-partial", details },
  });
}

it("prefers the host-confirmed parent archive outcome over a stale snapshot after partial failure", () => {
  assert.equal(
    archiveParentOutcome(
      partialRejection({ failedSessionIds: ["child"], parentArchived: true }),
      id("root"),
      catalog(),
      false,
    ),
    "archived",
  );
  assert.equal(
    archiveParentOutcome(
      partialRejection({ failedSessionIds: ["child"], parentArchived: false }),
      id("root"),
      catalog(row("root")),
      true,
    ),
    "deleted",
  );
  assert.equal(
    archiveParentOutcome(
      partialRejection({ failedSessionIds: ["child"] }),
      id("root"),
      catalog(),
      true,
    ),
    "archived",
  );
  assert.equal(
    archiveParentOutcome(
      partialRejection({ failedSessionIds: ["child"] }),
      id("root"),
      catalog(),
      false,
    ),
    "deleted",
  );
  assert.equal(
    archiveParentOutcome(
      partialRejection({ failedSessionIds: ["child"], parentArchived: "yes" }),
      id("root"),
      catalog(),
      false,
    ),
    "deleted",
  );
  assert.equal(archiveParentOutcome(new Error("other"), id("root"), catalog(), true), "archived");
  assert.deepEqual(
    archiveCompletionNotice(
      id("root"),
      archiveParentOutcome(
        partialRejection({ failedSessionIds: ["child"], parentArchived: true }),
        id("root"),
        catalog(),
        false,
      ),
      { stopActivity: false, failedChildren: 1 },
    ),
    { kind: "archived", sessionId: id("root"), failedChildren: 1 },
  );
});

it("reports a parent restored while its tree archive ran as restored, not deleted", () => {
  // The Host omits the parent outcome once a restore supersedes it, and the restore push
  // leaves the Workspace snapshot unarchived, the same as a deletion would.
  const omitted = partialRejection({ failedSessionIds: ["child"] });
  const restored = archiveParentOutcome(omitted, id("root"), catalog(row("root")), false);
  assert.equal(restored, "restored");
  assert.deepEqual(
    archiveCompletionNotice(id("root"), restored, { stopActivity: false, failedChildren: 2 }),
    { kind: "restored", failedChildren: 2 },
  );
  // A deleted parent leaves the Session list, which is what tells the two apart.
  assert.equal(archiveParentOutcome(omitted, id("root"), catalog(), false), "deleted");
  // A Subagent row stays listed once removed, so its presence reports no restore.
  const subagent = { ...row("root"), origin: "subagent" as const };
  assert.equal(archiveParentOutcome(omitted, id("root"), catalog(subagent), false), "deleted");
  // An archive push that still shows the parent archived outranks the list.
  assert.equal(archiveParentOutcome(omitted, id("root"), catalog(row("root")), true), "archived");
  // A write that settled without confirming the parent takes the same path.
  assert.equal(
    archiveParentOutcome(undefined, id("root"), catalog(row("root")), false),
    "restored",
  );
});

it("collects delete candidates in leaf-first order including archived children while excluding forks", () => {
  const fork = row("fork", null);
  fork.projectionValues = { ...fork.projectionValues, archiveForkParent: "root" };
  const grandchild = { ...row("grandchild", "child"), running: true };
  const list = catalog(
    row("root"),
    row("child", "root"),
    grandchild,
    row("archived-child", "root"),
    fork,
  );
  assert.deepEqual(deleteCandidates(list, id("root")), [
    { id: id("grandchild"), title: "grandchild", running: true },
    { id: id("child"), title: "child", running: false },
    { id: id("archived-child"), title: "archived-child", running: false },
  ]);
});

it("prunes hidden group members inside delegation trees without dropping visible descendants", () => {
  const list = catalog(
    row("p", null, 10),
    row("g-child", "p", 50),
    row("c-under-hidden-child", "g-child", 20),
    row("g-root", null, 30),
    row("c-under-hidden-root", "g-root", 40),
    row("d-under-c", "c-under-hidden-root", 45),
    row("g-pinned", null, 15),
    row("g-nested-under-pinned", "g-pinned", 60),
    row("c-under-pinned-branch", "g-nested-under-pinned", 25),
  );
  const ws = workspace(
    "ws",
    "p",
    "g-child",
    "c-under-hidden-child",
    "g-root",
    "c-under-hidden-root",
    "d-under-c",
    "g-pinned",
    "g-nested-under-pinned",
    "c-under-pinned-branch",
  );
  const rowState: SessionRowState = {
    pinnedSessionIds: [id("g-pinned")],
    archivedSessionIds: [],
    archivedFilter: "default",
  };
  const hiddenSessionIds = new Set(["g-child", "g-root", "g-pinned", "g-nested-under-pinned"]);
  const groups = deriveGroups(list, [ws], rowState, new Map(), {
    expandedGroups: ["ws"],
    excludePinned: true,
    hiddenSessionIds,
  });
  const wsGroup = groups.find((group) => group.key === "ws");
  assert.ok(wsGroup);
  assert.deepEqual(
    wsGroup.sessions.map((node) => node.id),
    ["p", "c-under-hidden-root", "c-under-pinned-branch"],
  );
  const pNode = wsGroup.sessions.find((node) => node.id === "p");
  assert.ok(pNode);
  assert.deepEqual(pNode.tree?.descendantIds, ["c-under-hidden-child"]);
  assert.deepEqual(
    visibleThreadRows([pNode], { p: true, "g-child": true }).map((node) => node.id),
    ["p", "c-under-hidden-child"],
  );
  assert.equal(pNode.tree?.children[0]?.tree.depth, 1);
  assert.equal(pNode.tree?.children[0]?.tree.parentId, "p");

  const promotedRoot = wsGroup.sessions.find((node) => node.id === "c-under-hidden-root");
  assert.ok(promotedRoot);
  assert.equal(promotedRoot.tree?.depth, 0);
  assert.equal(promotedRoot.tree?.parentId, null);
  assert.deepEqual(promotedRoot.tree?.descendantIds, ["d-under-c"]);
  assert.equal(promotedRoot.tree?.children[0]?.tree.depth, 1);
  assert.equal(promotedRoot.tree?.children[0]?.tree.parentId, "c-under-hidden-root");

  // Workspace strictly hides pinned hidden members even when excludePinned is false,
  // promoting non-hidden descendants while keeping g-pinned in the top Pinned section only.
  const withoutExcludePinned = deriveGroups(list, [ws], rowState, new Map(), {
    expandedGroups: ["ws"],
    excludePinned: false,
    hiddenSessionIds,
  });
  assert.deepEqual(
    withoutExcludePinned[0]?.sessions.map((node) => node.id),
    ["p", "c-under-hidden-root", "c-under-pinned-branch"],
  );
  assert.equal(
    withoutExcludePinned[0]?.sessions.some((node) => node.id === "g-pinned"),
    false,
  );

  // Top Pinned section retains g-pinned while pruning its hidden non-pinned child.
  const pinnedRows = deriveFlat(list, rowState.pinnedSessionIds, rowState, new Map(), undefined, {
    hiddenSessionIds,
  });
  assert.deepEqual(
    pinnedRows.map((node) => node.id),
    ["g-pinned"],
  );
  assert.deepEqual(pinnedRows[0]?.tree?.descendantIds, ["c-under-pinned-branch"]);

  // Archived-only filter stays exempt from hidden group member filtering.
  const archivedOnlyState: SessionRowState = {
    pinnedSessionIds: [id("g-pinned")],
    archivedSessionIds: [id("g-pinned")],
    archivedFilter: "only",
  };
  const archivedGroups = deriveGroups(list, [ws], archivedOnlyState, new Map(), {
    expandedGroups: ["ws"],
    excludePinned: true,
  });
  assert.deepEqual(
    archivedGroups.find((group) => group.key === "ws")?.sessions.map((node) => node.id),
    ["g-pinned"],
  );
});

it("keeps promoted children of hidden group members draggable in workspace and flat manual orders", () => {
  const list = catalog(
    row("g-parent", null, 30),
    row("c-promoted", "g-parent", 20),
    row("other", null, 10),
  );
  const ws = workspace("ws", "g-parent", "c-promoted", "other");
  const hiddenSessionIds = new Set(["g-parent"]);

  const visibleForest = deriveThreadForest(list, state, new Map(), hiddenSessionIds);
  const visibleRoots = new Map(visibleForest.map((node) => [node.id, node]));
  const treeOrder = threadTreeOrderSource(list, state, visibleForest);

  assert.equal(treeOrder.rootIds.has(id("c-promoted")), true);
  assert.equal(treeOrder.rootIds.has(id("g-parent")), false);

  const { memberIds } = workspaceTreeMembers(ws.sessionIds, treeOrder);
  assert.deepEqual(memberIds, ["c-promoted", "other"]);

  const orderedWs = { ...ws, sessionIds: orderByRecency(memberIds, treeOrder.summaries) };
  const wsGroup = deriveGroups(list, [orderedWs], state, new Map(), {
    expandedGroups: ["ws"],
    excludePinned: true,
    hiddenSessionIds,
  }).find((group) => group.key === "ws");
  assert.ok(wsGroup);
  assert.deepEqual(
    wsGroup.sessions.map((node) => node.id),
    ["c-promoted", "other"],
  );

  // Drag promoted child after sibling root.
  const draggedPromoted = sessionDragOrder(
    orderedWs.sessionIds,
    wsGroup.sessions,
    { sessionId: id("c-promoted"), pinned: false },
    { id: id("other"), half: "after" },
  );
  assert.deepEqual(draggedPromoted, ["other", "c-promoted"]);
  assert.deepEqual(reconcileManualOrder(memberIds, draggedPromoted, treeOrder.summaries, state), [
    "other",
    "c-promoted",
  ]);

  // Drag sibling root before promoted child in flat list.
  const flatIds = list.ids.filter((sessionId) => treeOrder.rootIds.has(sessionId));
  const flatRows = deriveFlat(list, flatIds, state, new Map(), visibleRoots, {
    floatPinned: false,
  });
  assert.deepEqual(
    flatRows.map((node) => node.id),
    ["c-promoted", "other"],
  );
  const draggedOntoPromoted = sessionDragOrder(
    flatIds,
    flatRows,
    { sessionId: id("other"), pinned: false },
    { id: id("c-promoted"), half: "before" },
    false,
  );
  assert.deepEqual(draggedOntoPromoted, ["other", "c-promoted"]);
});

it("promotes pinned descendants of hidden unpinned group members into pinned rows without losing them", () => {
  const list = catalog(
    row("g-parent", null, 30),
    row("c-pinned", "g-parent", 20),
    row("d-child", "c-pinned", 15),
    row("other", null, 10),
  );
  const ws = workspace("ws", "g-parent", "c-pinned", "d-child", "other");
  const rowState: SessionRowState = {
    pinnedSessionIds: [id("c-pinned")],
    archivedSessionIds: [],
    archivedFilter: "default",
  };
  const hiddenSessionIds = new Set(["g-parent"]);

  const visibleForest = deriveThreadForest(list, rowState, new Map(), hiddenSessionIds);
  const visibleRoots = new Map(visibleForest.map((node) => [node.id, node]));

  // Pinned section resolves the promoted child as a top-level pinned root with its subtree intact.
  const pinnedRows = deriveFlat(
    list,
    rowState.pinnedSessionIds,
    rowState,
    new Map(),
    visibleRoots,
  ).filter((node) => node.pinned);
  assert.deepEqual(
    pinnedRows.map((node) => node.id),
    ["c-pinned"],
  );
  assert.equal(pinnedRows[0]?.tree?.depth, 0);
  assert.equal(pinnedRows[0]?.tree?.parentId, null);
  assert.deepEqual(pinnedRows[0]?.tree?.descendantIds, ["d-child"]);

  // Direct deriveFlat with hiddenSessionIds (without precomputedRoots) matches.
  assert.deepEqual(
    deriveFlat(list, rowState.pinnedSessionIds, rowState, new Map(), undefined, {
      hiddenSessionIds,
    }).map((node) => node.id),
    ["c-pinned"],
  );

  // Workspace excludes the pinned promoted child (shown in Pinned) while retaining non-pinned siblings.
  const wsGroup = deriveGroups(list, [ws], rowState, new Map(), {
    expandedGroups: ["ws"],
    excludePinned: true,
    hiddenSessionIds,
  }).find((group) => group.key === "ws");
  assert.ok(wsGroup);
  assert.deepEqual(
    wsGroup.sessions.map((node) => node.id),
    ["other"],
  );
});

it("windows expanded child sessions to the first five while keeping active and selected subtrees visible", () => {
  const children = Array.from({ length: 30 }, (_, index) => ({
    id: `c-${index}`,
    parent: "root",
    updatedAt: 1000 - index,
    running: index === 12,
    pendingInteraction: index === 18 ? "approval" : undefined,
    completed: false,
  }));
  const roots = buildThreadTree(
    [{ id: "root", parent: null, updatedAt: 100, running: false, completed: false }, ...children],
    (entry) => entry.parent,
  );
  const root = roots[0];
  assert.ok(root);

  const initial = threadChildrenWindow(root.tree.children, THREAD_CHILDREN_INITIAL_LIMIT, {
    currentId: "c-25",
  });
  assert.deepEqual(
    initial.rows.map((node) => node.id),
    ["c-0", "c-1", "c-2", "c-3", "c-4", "c-12", "c-18", "c-25"],
  );
  assert.equal(initial.hiddenCount, 22);

  // Selecting an already-visible child does not expand or duplicate the initial window.
  const selectedInWindow = threadChildrenWindow(root.tree.children, THREAD_CHILDREN_INITIAL_LIMIT, {
    currentId: "c-2",
    revealId: "c-2",
  });
  assert.deepEqual(
    selectedInWindow.rows.map((node) => node.id),
    ["c-0", "c-1", "c-2", "c-3", "c-4", "c-12", "c-18"],
  );
  assert.equal(selectedInWindow.hiddenCount, 23);

  // Expanding by one page reveals 20 more ordinary siblings while keeping order intact:
  // 25 ordinary rows (now including c-25) plus the 2 always-visible active rows = 27.
  const nextPage = threadChildrenWindow(
    root.tree.children,
    THREAD_CHILDREN_INITIAL_LIMIT + THREAD_CHILDREN_PAGE_SIZE,
    { currentId: "c-25" },
  );
  assert.equal(nextPage.rows.length, 27);
  assert.equal(nextPage.hiddenCount, 3);

  const allShown = threadChildrenWindow(
    root.tree.children,
    THREAD_CHILDREN_INITIAL_LIMIT + THREAD_CHILDREN_PAGE_SIZE * 2,
    { currentId: "c-25" },
  );
  assert.equal(allShown.rows.length, 30);
  assert.equal(allShown.hiddenCount, 0);
});

it("applies per-parent child windows across nested subtrees and emits matching keyboard/overflow row keys", () => {
  const source = [
    { id: "root", parent: null, updatedAt: 1000, running: false, completed: false },
    ...Array.from({ length: 8 }, (_, i) => ({
      id: `child-${i}`,
      parent: "root",
      updatedAt: 900 - i * 10,
      running: false,
      completed: false,
    })),
    // Grandchildren under child-6 (outside root's default first 5 children).
    ...Array.from({ length: 7 }, (_, i) => ({
      id: `grand-${i}`,
      parent: "child-6",
      updatedAt: 800 - i * 10,
      running: i === 6,
      completed: false,
    })),
    // Grandchildren under child-7 (also outside first 5), containing the selected target.
    ...Array.from({ length: 7 }, (_, i) => ({
      id: `target-grand-${i}`,
      parent: "child-7",
      updatedAt: 700 - i * 10,
      running: false,
      completed: false,
    })),
  ];
  const roots = buildThreadTree(source, (entry) => entry.parent);
  const expansion = { root: true, "child-6": true, "child-7": true };
  const options = {
    defaultChildLimit: THREAD_CHILDREN_INITIAL_LIMIT,
    currentId: "target-grand-6",
  };

  // Both child-6 (running descendant) and child-7 (selected descendant) are kept visible under root.
  const rows = visibleThreadRows(roots, expansion, options);
  assert.deepEqual(
    rows.map((node) => node.id),
    [
      "root",
      "child-0",
      "child-1",
      "child-2",
      "child-3",
      "child-4",
      "child-6",
      "grand-0",
      "grand-1",
      "grand-2",
      "grand-3",
      "grand-4",
      "grand-6",
      "child-7",
      "target-grand-0",
      "target-grand-1",
      "target-grand-2",
      "target-grand-3",
      "target-grand-4",
      "target-grand-6",
    ],
  );

  // Row keys include inline overflow controls in exact preorder and preserve tree key prefixes.
  assert.deepEqual(
    visibleThreadRowKeys(roots, expansion, (sessionId) => `recent:${sessionId}`, options),
    [
      "recent:root",
      "recent:child-0",
      "recent:child-1",
      "recent:child-2",
      "recent:child-3",
      "recent:child-4",
      "recent:child-6",
      "recent:grand-0",
      "recent:grand-1",
      "recent:grand-2",
      "recent:grand-3",
      "recent:grand-4",
      "recent:grand-6",
      "recent:overflow-children:child-6",
      "recent:child-7",
      "recent:target-grand-0",
      "recent:target-grand-1",
      "recent:target-grand-2",
      "recent:target-grand-3",
      "recent:target-grand-4",
      "recent:target-grand-6",
      "recent:overflow-children:child-7",
      "recent:overflow-children:root",
    ],
  );

  // Raising root's child limit reveals child-5 and removes root's overflow key without changing nested limits.
  const expandedRootKeys = visibleThreadRowKeys(
    roots,
    expansion,
    (sessionId) => `linked:ws-1:${sessionId}`,
    {
      ...options,
      childLimits: { root: THREAD_CHILDREN_INITIAL_LIMIT + THREAD_CHILDREN_PAGE_SIZE },
    },
  );
  assert.ok(expandedRootKeys.includes("linked:ws-1:child-5"));
  assert.ok(!expandedRootKeys.includes("linked:ws-1:overflow-children:root"));
  assert.ok(expandedRootKeys.includes("linked:ws-1:overflow-children:child-6"));
  assert.equal(threadChildrenOverflowKey("p1", "session:p1"), "session:overflow-children:p1");
  assert.equal(threadChildrenOverflowKey("p1", "recent:p1"), "recent:overflow-children:p1");
  assert.equal(
    threadChildrenOverflowKey("p1", "linked:ws-1:p1"),
    "linked:ws-1:overflow-children:p1",
  );
});

it("prefers authoritative serverDescendantCount over truncated loaded counts and drives local-then-remote child pagination", () => {
  const parent: SessionSummary = {
    ...row("parent", null, 500),
    projectionValues: {
      threadTreeParent: null,
      threadTreeDescendantCount: 220,
      threadReference: { hostId: "remote-peer:p1", threadId: "parent" },
    },
  };
  const loadedChildren = Array.from({ length: 36 }, (_, i): SessionSummary => ({
    ...row(`child-${i}`, "parent", 400 - i),
    projectionValues: {
      threadTreeParent: "parent",
      threadTreeDescendantCount: 0,
      threadReference: { hostId: "remote-peer:p1", threadId: `child-${i}` },
    },
  }));
  const list = catalog(parent, ...loadedChildren);

  const forest = deriveThreadForest(list, state, new Map());
  assert.equal(forest.length, 1);
  const root = forest[0]!;
  assert.equal(root.tree?.descendantCount, 36);
  assert.equal(root.serverDescendantCount, 220);
  assert.equal(effectiveThreadDescendantCount(root), 220);
  assert.equal(unloadedThreadDescendantCount(root), 184);

  // Initial expansion renders only 5 rows locally; remaining = 31 local + 184 unloaded = 215,
  // and clicking "Show more" reveals local children first before fetching from server.
  const firstWindow = threadChildrenWindow(root.tree!.children, THREAD_CHILDREN_INITIAL_LIMIT);
  assert.equal(firstWindow.rows.length, 5);
  assert.equal(firstWindow.hiddenCount, 31);
  const firstMore = threadChildrenMoreInfo(root, firstWindow.hiddenCount, "idle");
  assert.deepEqual(firstMore, {
    visible: true,
    remainingCount: 215,
    unloadedCount: 184,
    needsServerFetch: false,
    loading: false,
    retry: false,
  });

  // Once all 36 locally loaded rows are revealed, button switches to server fetch with 184 remaining.
  const allLocalWindow = threadChildrenWindow(
    root.tree!.children,
    THREAD_CHILDREN_INITIAL_LIMIT + THREAD_CHILDREN_PAGE_SIZE * 2,
  );
  assert.equal(allLocalWindow.rows.length, 36);
  assert.equal(allLocalWindow.hiddenCount, 0);
  const remoteMore = threadChildrenMoreInfo(root, allLocalWindow.hiddenCount, "idle");
  assert.deepEqual(remoteMore, {
    visible: true,
    remainingCount: 184,
    unloadedCount: 184,
    needsServerFetch: true,
    loading: false,
    retry: false,
  });
  assert.equal(threadChildrenMoreInfo(root, 0, "loading").loading, true);
  assert.equal(threadChildrenMoreInfo(root, 0, "retry").retry, true);
  assert.equal(threadChildrenMoreInfo(root, 0, "done").visible, false);

  // Keyboard row keys retain the overflow control while server descendants remain unloaded.
  const keys = visibleThreadRowKeys([root], { parent: true }, (sid) => `session:${sid}`, {
    defaultChildLimit: THREAD_CHILDREN_INITIAL_LIMIT,
    childLimits: { parent: 45 },
    hasMoreChildren: (node) => unloadedThreadDescendantCount(node) > 0,
  });
  assert.ok(keys.includes("session:overflow-children:parent"));

  // Under archived-only filter, unarchived serverDescendantCount is ignored.
  const archivedOnlyForest = deriveThreadForest(
    list,
    { ...state, archivedSessionIds: [id("parent")], archivedFilter: "only" },
    new Map(),
  );
  assert.equal(archivedOnlyForest[0]?.serverDescendantCount, undefined);
  assert.equal(effectiveThreadDescendantCount(archivedOnlyForest[0]!), 0);

  // Under archivedFilter="show", archived loaded descendants must not mask unloaded unarchived ones.
  const showParent: SessionSummary = {
    ...row("show-parent", null, 500),
    projectionValues: { threadTreeParent: null, threadTreeDescendantCount: 10 },
  };
  const showChildren: SessionSummary[] = [
    ...Array.from({ length: 8 }, (_, i) => ({
      ...row(`live-${i}`, "show-parent", 400 - i),
      projectionValues: { threadTreeParent: "show-parent", threadTreeDescendantCount: 0 },
    })),
    ...Array.from({ length: 3 }, (_, i) => ({
      ...row(`arch-${i}`, "show-parent", 300 - i),
      projectionValues: { threadTreeParent: "show-parent", threadTreeDescendantCount: 0 },
    })),
  ];
  const showForest = deriveThreadForest(
    catalog(showParent, ...showChildren),
    {
      ...state,
      archivedSessionIds: [id("arch-0"), id("arch-1"), id("arch-2")],
      archivedFilter: "show",
    },
    new Map(),
  );
  const showRoot = showForest[0]!;
  assert.equal(showRoot.tree?.descendantCount, 11);
  assert.equal(showRoot.tree?.unarchivedDescendantCount, 8);
  assert.equal(unloadedThreadDescendantCount(showRoot), 2);
  assert.equal(effectiveThreadDescendantCount(showRoot), 13);
  assert.equal(effectiveThreadDescendantCount(showRoot, "done"), 11);
  assert.deepEqual(threadChildrenMoreInfo(showRoot, 0, "idle"), {
    visible: true,
    remainingCount: 2,
    unloadedCount: 2,
    needsServerFetch: true,
    loading: false,
    retry: false,
  });
});

it("uses the current recursive tree for the collapsed count after the last descendant page", () => {
  const parent = row("root");
  parent.projectionValues = { ...parent.projectionValues, threadTreeDescendantCount: 5 };
  const child = row("child", "root");
  const grandchild = row("grandchild", "child");
  const orphan = row("orphan", "missing-parent");
  const list = catalog(parent, child, grandchild, orphan);
  const forest = deriveThreadForest(list, state, new Map());
  const root = forest.find((node) => node.id === parent.id)!;

  assert.deepEqual(new Set(forest.map((node) => node.id)), new Set([parent.id, orphan.id]));
  assert.equal(effectiveThreadDescendantCount(root, "retry"), 5);
  assert.equal(effectiveThreadDescendantCount(root, "done"), 2);
  assert.equal(threadChildrenMoreInfo(root, 0, "done").visible, false);
  assert.equal(threadChildrenMoreInfo(root, 1, "done").remainingCount, 1);
  assert.equal(effectiveThreadDescendantCount(root, "idle"), 5);

  const recoveredParent = row("missing-parent", "root");
  const updated = deriveThreadForest(
    catalog(parent, child, grandchild, orphan, recoveredParent),
    state,
    new Map(),
  );
  assert.equal(effectiveThreadDescendantCount(updated[0]!, "done"), 4);
});

it("suppresses parent completed status while an unarchived delegated child is running and guards duplicates and cycles", () => {
  const parent = row("parent");
  const runningChild = { ...row("child-running", "parent"), running: true };
  const archivedChild = { ...row("child-archived", "parent"), running: true };
  const list = catalog(parent, runningChild, archivedChild);
  const statuses = new Map([
    [id("parent"), { running: false, completionUnread: true, pendingInteraction: undefined }],
    [
      id("child-running"),
      { running: true, completionUnread: false, pendingInteraction: undefined },
    ],
    [
      id("child-archived"),
      { running: true, completionUnread: false, pendingInteraction: undefined },
    ],
  ]);

  const activeForest = deriveThreadForest(
    list,
    { ...state, archivedSessionIds: [id("child-archived")] },
    statuses,
  );
  const activeParent = activeForest.find((node) => node.id === id("parent"));
  assert.equal(activeParent?.completed, false);

  // Once the only unarchived delegated child stops (archived running child is ignored), parent becomes completed.
  const settledStatuses = new Map(statuses);
  settledStatuses.set(id("child-running"), {
    running: false,
    completionUnread: true,
    pendingInteraction: undefined,
  });
  const settledList = catalog(parent, { ...runningChild, running: false }, archivedChild);
  const settledForest = deriveThreadForest(
    settledList,
    { ...state, archivedSessionIds: [id("child-archived")] },
    settledStatuses,
  );
  assert.equal(settledForest.find((node) => node.id === id("parent"))?.completed, true);

  // Duplicate presence in subagentCatalog and threadTreeParent must not double-count, and cycles must not loop.
  const dupList = catalog(parent, runningChild);
  dupList.projectionsBySession = {
    [id("parent")]: {
      state: "ready",
      error: null,
      values: {
        subagentCatalog: [{ id: id("child-running"), mode: "unknown", createdAt: 1, label: "Dup" }],
      },
    },
  };
  const dupParent = deriveThreadForest(dupList, state, statuses).find(
    (node) => node.id === id("parent"),
  );
  assert.equal(dupParent?.completed, false);
  assert.equal(dupParent?.runningSubagentCount, 1);

  const cycleA = row("cycle-a", "cycle-b");
  const cycleB = { ...row("cycle-b", "cycle-a"), running: true };
  const selfLoop = { ...row("self-loop", "self-loop"), running: false };
  const cycleStatuses = new Map([
    [id("cycle-a"), { running: false, completionUnread: true, pendingInteraction: undefined }],
    [id("cycle-b"), { running: true, completionUnread: false, pendingInteraction: undefined }],
    [id("self-loop"), { running: false, completionUnread: true, pendingInteraction: undefined }],
  ]);
  const cycleForest = deriveThreadForest(catalog(cycleA, cycleB, selfLoop), state, cycleStatuses);
  assert.equal(cycleForest.find((node) => node.id === id("cycle-a"))?.completed, true);
  assert.equal(cycleForest.find((node) => node.id === id("self-loop"))?.completed, true);

  // An unarchived running grandchild under an archived intermediate child still suppresses parent completed.
  const gp = row("gp");
  const archivedMid = { ...row("archived-mid", "gp"), running: false };
  const liveGrandchild = { ...row("live-grandchild", "archived-mid"), running: true };
  const deepStatuses = new Map([
    [id("gp"), { running: false, completionUnread: true, pendingInteraction: undefined }],
    [
      id("archived-mid"),
      { running: false, completionUnread: false, pendingInteraction: undefined },
    ],
    [
      id("live-grandchild"),
      { running: true, completionUnread: false, pendingInteraction: undefined },
    ],
  ]);
  const deepForest = deriveThreadForest(
    catalog(gp, archivedMid, liveGrandchild),
    { ...state, archivedSessionIds: [id("archived-mid")] },
    deepStatuses,
  );
  assert.equal(deepForest.find((node) => node.id === id("gp"))?.completed, false);
});

it("keeps both handed-off source and target rows visible independently in the sidebar", () => {
  const source = {
    ...row("handoff-source"),
    projectionValues: { codexhostHandoffTarget: id("handoff-target") },
  };
  const target = row("handoff-target");
  const list = catalog(source, target);
  const state = {
    archivedSessionIds: [],
    pinnedSessionIds: [],
    archivedFilter: "default" as const,
  };

  const idleForest = deriveThreadForest(list, state, new Map());
  assert.deepEqual(
    idleForest.map((node) => node.id),
    [id("handoff-source"), id("handoff-target")],
  );

  // A handed-off source with loaded visible delegated children keeps its subtree intact alongside the target.
  const child = row("delegated-child", "handoff-source");
  const loadedChildrenForest = deriveThreadForest(catalog(source, child, target), state, new Map());
  assert.deepEqual(
    loadedChildrenForest.map((node) => node.id),
    [id("handoff-source"), id("handoff-target")],
  );
  assert.deepEqual(
    loadedChildrenForest[0]?.tree?.children.map((node) => node.id),
    [id("delegated-child")],
  );

  // Even when delegated children are archived under the default filter, the handed-off source stays visible.
  const archivedChildForest = deriveThreadForest(
    catalog(source, child, target),
    { ...state, archivedSessionIds: [id("delegated-child")] },
    new Map(),
  );
  assert.deepEqual(
    archivedChildForest.map((node) => node.id),
    [id("handoff-source"), id("handoff-target")],
  );
});

it("indexes a forest and shifts member delegation subtrees across multiple levels", () => {
  const forest = deriveThreadForest(
    catalog(
      row("member-a", null, 10),
      row("child-a1", "member-a", 20),
      row("grandchild-a1", "child-a1", 30),
    ),
    state,
    new Map(),
  );
  const byId = indexThreadForest(forest);
  assert.equal(byId.size, 3);
  const member = byId.get(id("member-a"));
  assert.ok(member);

  const shifted = shiftThreadTreeDepth(member, 1, "recent-group:room-1");
  assert.equal(shifted.tree?.depth, 1);
  assert.equal(shifted.tree?.parentId, "recent-group:room-1");
  const child = shifted.tree?.children[0];
  assert.equal(child?.id, id("child-a1"));
  assert.equal(child?.tree?.depth, 2);
  assert.equal(child?.tree?.parentId, id("member-a"));
  const grandchild = child?.tree?.children[0];
  assert.equal(grandchild?.id, id("grandchild-a1"));
  assert.equal(grandchild?.tree?.depth, 3);
  assert.equal(grandchild?.tree?.parentId, id("child-a1"));
});

it("retains fallback member rows for remote, blank, unloaded, and archived members outside rawForest", () => {
  const blankSummary: SessionSummary = {
    ...row("local-blank", null, 50),
    title: "",
    displayTitle: "",
    blank: true,
  };
  const archivedSummary = row("local-archived", null, 40);
  const loadedSummary = row("local-loaded", null, 60);
  const list = catalog(blankSummary, archivedSummary, loadedSummary);
  const forest = deriveThreadForest(
    list,
    { ...state, archivedSessionIds: [id("local-archived")] },
    new Map(),
  );
  const forestById = indexThreadForest(forest);
  assert.equal(forestById.has(id("local-blank")), false);
  assert.equal(forestById.has(id("local-archived")), false);
  assert.equal(forestById.has(id("local-loaded")), true);

  const nodes = resolveGroupMemberNodes(
    {
      roomId: "room-mixed",
      title: "Mixed",
      pinned: false,
      updatedAt: 100,
      members: [
        {
          memberId: "m-remote",
          threadId: id("web-remote:peer-1:sess-1"),
          displayName: "Remote Bot",
          openable: false,
          remote: { hostId: "remote-peer:p1", displayName: "Peer 1", online: false },
        },
        {
          memberId: "m-blank",
          threadId: id("local-blank"),
          displayName: "Blank Local",
          openable: true,
        },
        {
          memberId: "m-unloaded",
          threadId: id("local-unloaded"),
          displayName: "Older Paged Local",
          openable: true,
        },
        {
          memberId: "m-archived",
          threadId: id("local-archived"),
          displayName: "Archived Local",
          openable: true,
        },
        {
          memberId: "m-loaded",
          threadId: id("local-loaded"),
          displayName: "Loaded Local",
          openable: true,
        },
      ],
    },
    "group:room-mixed",
    forestById,
    { list, archivedSessionIds: [id("local-archived")] },
  );

  assert.deepEqual(
    nodes.map((node) => node.id),
    [
      id("web-remote:peer-1:sess-1"),
      id("local-blank"),
      id("local-unloaded"),
      id("local-archived"),
      id("local-loaded"),
    ],
  );
  assert.deepEqual(nodes[0]?.groupMemberFallback, {
    displayName: "Remote Bot",
    openable: false,
  });
  assert.equal(nodes[0]?.remote?.hostId, "remote-peer:p1");
  assert.equal(nodes[0]?.remote?.state, "offline");

  assert.deepEqual(nodes[1]?.groupMemberFallback, {
    displayName: "Blank Local",
    openable: true,
  });
  assert.equal(nodes[1]?.blank, true);

  assert.deepEqual(nodes[2]?.groupMemberFallback, {
    displayName: "Older Paged Local",
    openable: true,
  });
  assert.equal(nodes[2]?.blank, true);

  assert.equal(nodes[3]?.archived, true);
  assert.equal(nodes[3]?.blank, false);
  assert.deepEqual(nodes[3]?.groupMemberFallback, {
    displayName: "Archived Local",
    openable: true,
  });

  assert.equal(nodes[4]?.groupMemberFallback, undefined);
  assert.equal(nodes[4]?.tree?.parentId, "group:room-mixed");

  // Remote rooms must not match local forestById entries even if raw thread IDs collide.
  const remoteRoomNodes = resolveGroupMemberNodes(
    {
      roomId: "remote-room",
      title: "Remote Room",
      pinned: false,
      updatedAt: 100,
      remote: { hostId: "remote-peer:p1", displayName: "Peer 1", state: "connected" },
      members: [
        {
          memberId: "m-1",
          threadId: id("local-loaded"),
          displayName: "Remote Member",
          openable: false,
        },
      ],
    },
    "group:remote-room",
    forestById,
    { list },
  );
  assert.equal(remoteRoomNodes.length, 1);
  assert.deepEqual(remoteRoomNodes[0]?.groupMemberFallback, {
    displayName: "Remote Member",
    openable: false,
  });
});

it("deduplicates ancestor/descendant members independently of roster order and collects shown descendants", () => {
  const forest = deriveThreadForest(
    catalog(
      row("member-a", null, 10),
      row("member-b", "member-a", 20),
      row("leaf-c", "member-b", 30),
    ),
    state,
    new Map(),
  );
  const forestById = indexThreadForest(forest);

  const memberB = {
    memberId: "m-b",
    threadId: id("member-b"),
    displayName: "B",
    openable: true,
  } as const;
  const memberA = {
    memberId: "m-a",
    threadId: id("member-a"),
    displayName: "A",
    openable: true,
  } as const;

  const reversedOrderNodes = resolveGroupMemberNodes(
    {
      roomId: "room-order",
      title: "Order",
      pinned: false,
      updatedAt: 100,
      members: [memberB, memberA],
    },
    "recent-group:room-order",
    forestById,
  );
  const forwardOrderNodes = resolveGroupMemberNodes(
    {
      roomId: "room-order",
      title: "Order",
      pinned: false,
      updatedAt: 100,
      members: [memberA, memberB],
    },
    "recent-group:room-order",
    forestById,
  );

  assert.deepEqual(
    reversedOrderNodes.map((node) => node.id),
    [id("member-a")],
  );
  assert.deepEqual(
    forwardOrderNodes.map((node) => node.id),
    [id("member-a")],
  );
  assert.deepEqual(
    reversedOrderNodes[0]?.tree?.children.map((child) => child.id),
    [id("member-b")],
  );
  assert.deepEqual(
    [...collectGroupShownMemberIds(reversedOrderNodes)],
    [id("member-a"), id("member-b"), id("leaf-c")],
  );
});

it("preserves full group projection prefixes on Show more overflow keys", () => {
  assert.equal(threadTreeRowKeyPrefix("group:room-1:member-a"), "group:room-1:");
  assert.equal(
    threadTreeRowKeyPrefix("pinned-group:room-1:web-remote:peer:t1"),
    "pinned-group:room-1:",
  );
  assert.equal(threadTreeRowKeyPrefix("recent-group:room-1:member-a"), "recent-group:room-1:");
  assert.equal(threadTreeRowKeyPrefix("linked:ws-1:member-a"), "linked:ws-1:");
  assert.equal(threadTreeRowKeyPrefix("recent:member-a"), "recent:");
  assert.equal(threadTreeRowKeyPrefix("session:member-a"), "session:");

  assert.equal(
    threadChildrenOverflowKey("member-a", "group:room-1:member-a"),
    "group:room-1:overflow-children:member-a",
  );
  assert.equal(
    threadChildrenOverflowKey("member-a", "pinned-group:room-1:member-a"),
    "pinned-group:room-1:overflow-children:member-a",
  );
  assert.equal(
    threadChildrenOverflowKey("member-a", "recent-group:room-1:member-a"),
    "recent-group:room-1:overflow-children:member-a",
  );
  assert.equal(threadTreeRowKeyPrefix("activity-group:room-1:member-a"), "activity-group:room-1:");
  assert.equal(
    threadChildrenOverflowKey("member-a", "activity-group:room-1:member-a"),
    "activity-group:room-1:overflow-children:member-a",
  );

  const children = Array.from({ length: THREAD_CHILDREN_INITIAL_LIMIT + 2 }, (_, idx) =>
    row(`child-${idx}`, "member-a", idx + 1),
  );
  const forest = deriveThreadForest(
    catalog(row("member-a", null, 1), ...children),
    state,
    new Map(),
  );
  const byId = indexThreadForest(forest);
  for (const prefix of ["group:room-1", "activity-group:room-1"]) {
    const member = shiftThreadTreeDepth(byId.get(id("member-a"))!, 1, prefix);
    const keys = visibleThreadRowKeys(
      [member],
      { [id("member-a")]: true },
      (nodeId) => `${prefix}:${nodeId}`,
      { defaultChildLimit: THREAD_CHILDREN_INITIAL_LIMIT },
    );
    assert.equal(keys.at(-1), `${prefix}:overflow-children:${id("member-a")}`);
  }
});

it("resolves host-matched remote group members with delegated children and former seats while isolating cross-host and transitive seats", () => {
  const remoteRow = (
    sessionId: string,
    hostId: string,
    parent: string | null,
    updatedAt: number,
    remoteState = "connected",
  ) => ({
    ...row(sessionId, parent, updatedAt),
    projectionValues: {
      threadTreeParent: parent,
      threadReference: { hostId, threadId: sessionId },
      remoteHost: {
        hostId,
        displayName: hostId === "remote-peer:p1" ? "Peer 1" : "Peer 2",
        state: remoteState,
      },
    },
  });

  const list = catalog(
    remoteRow("web-remote:p1-m1", "remote-peer:p1", null, 300),
    remoteRow("web-remote:p1-child", "remote-peer:p1", "web-remote:p1-m1", 320),
    remoteRow("web-remote:p1-former", "remote-peer:p1", null, 200),
    remoteRow("web-remote:p1-offline-cached", "remote-peer:p1", null, 250, "disconnected"),
    // Same ID on a different remote host must not match a Peer 1 room.
    remoteRow("web-remote:p2-other", "remote-peer:p2", null, 400),
    // Colliding node on peer-2 matching transitive seat's threadId must never be resolved.
    remoteRow("web-remote:p1-transitive-p2", "remote-peer:p2", null, 500),
  );
  const forest = deriveThreadForest(list, state, new Map());
  const forestById = indexThreadForest(forest);

  const nodes = resolveGroupMemberNodes(
    {
      roomId: "remote-room-1",
      title: "Remote Squad",
      pinned: false,
      updatedAt: 500,
      remote: { hostId: "remote-peer:p1", displayName: "Peer 1", state: "connected" },
      members: [
        {
          memberId: "m-online",
          threadId: id("web-remote:p1-m1"),
          formerThreadIds: [id("web-remote:p1-former"), id("web-remote:p2-other")],
          displayName: "Online Member",
          openable: true,
          remote: { hostId: "remote-peer:p1", displayName: "Peer 1", online: true },
        },
        {
          memberId: "m-offline-cached",
          threadId: id("web-remote:p1-offline-cached"),
          displayName: "Cached Offline Member",
          openable: false,
          remote: {
            hostId: "remote-peer:p1",
            displayName: "Peer 1",
            state: "disconnected",
            online: false,
          },
        },
        {
          memberId: "m-offline-unloaded",
          threadId: id("web-remote:p1-unloaded"),
          displayName: "Unloaded Offline Member",
          openable: false,
          remote: {
            hostId: "remote-peer:p1",
            displayName: "Peer 1",
            state: "offline",
            online: false,
          },
        },
        {
          memberId: "m-wrong-host",
          threadId: id("web-remote:p2-other"),
          displayName: "Wrong Host Collision",
          openable: true,
          remote: { hostId: "remote-peer:p1", displayName: "Peer 1", online: true },
        },
        {
          memberId: "m-transitive",
          threadId: id("web-remote:p1-transitive-p2"),
          displayName: "Transitive Peer 2",
          openable: false,
          remote: { hostId: "remote-peer:p2", displayName: "Peer 2", online: false },
        },
      ],
    },
    "recent-group:remote-room-1",
    forestById,
    { list },
    { includeFormerThreads: true },
  );

  assert.deepEqual(
    nodes.map((node) => node.id),
    [
      id("web-remote:p1-m1"),
      id("web-remote:p1-offline-cached"),
      id("web-remote:p1-unloaded"),
      id("web-remote:p2-other"),
      id("web-remote:p1-transitive-p2"),
    ],
  );
  // 1. Online remote member resolves from forestById with delegated child + same-host former seat only
  assert.equal(nodes[0]?.groupMemberFallback, undefined);
  assert.deepEqual(
    nodes[0]?.tree?.children.map((child) => child.id),
    [id("web-remote:p1-child"), id("web-remote:p1-former")],
  );
  // 2. Cached offline remote member resolves from forestById
  assert.equal(nodes[1]?.groupMemberFallback, undefined);
  assert.equal(nodes[1]?.remote?.state, "disconnected");
  // 3. Unloaded offline remote member stays disabled fallback with remote marker
  assert.deepEqual(nodes[2]?.groupMemberFallback, {
    displayName: "Unloaded Offline Member",
    openable: false,
  });
  assert.equal(nodes[2]?.remote?.state, "offline");
  // 4. Cross-host ID collision does not resolve peer-2 node under peer-1 member
  assert.deepEqual(nodes[3]?.groupMemberFallback, {
    displayName: "Wrong Host Collision",
    openable: true,
  });
  assert.equal(nodes[3]?.blank, true);
  // 5. Transitive foreign-peer member never resolves forestById and stays disabled
  assert.deepEqual(nodes[4]?.groupMemberFallback, {
    displayName: "Transitive Peer 2",
    openable: false,
  });
  assert.equal(nodes[4]?.blank, true);
});
