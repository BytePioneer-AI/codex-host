import assert from "node:assert/strict";
import { it } from "node:test";
import {
  collectHiddenGroupMemberIds,
  collectHiddenMetadataSessionIds,
  collectHiddenSidebarSessionIds,
  collectSidebarHiddenSets,
  filterVisibleSidebarSessions,
  GROUP_INITIAL_ROWS,
  needsWorkspaceHistoryFill,
  recentExpandCrossesWatermark,
  recentPaginatedCatalogWatermark,
  recentShouldPrefetchPage,
  recentSidebarWindow,
  sessionGroupCanExpand,
  sidebarWindow,
  WORKSPACE_INITIAL_ROWS,
  workspaceWindow,
} from "../src/client/rows/sidebar-window.ts";
import {
  catalogPaginationKey,
  RECENT_AUTO_PREFETCH_PAGE_LIMIT,
  recentCanContinue,
  type CatalogPaginationSnapshot,
} from "../src/client/rows/recent-pagination.ts";

const rows = () =>
  Array.from({ length: 40 }, (_, i) => ({
    id: String(i),
    blank: false,
    pinned: false,
    running: false,
    runningSubagentCount: 0,
  }));

it("keeps the current and search target visible without expanding all intervening history", () => {
  const result = sidebarWindow(rows(), 5, "38", "39");
  assert.deepEqual(
    result.rows.map((row) => row.id),
    ["0", "1", "2", "3", "4", "38", "39"],
  );
  assert.equal(result.hiddenCount, 33);
});
it("selecting within the initial window does not reveal another row or duplicate the selection", () => {
  assert.equal(sidebarWindow(rows(), 5, "2", "2").rows.length, 5);
});
it("keeps the workspace window stable when visible conversations become active", () => {
  const source = rows();
  const visibleIds = () => sidebarWindow(source, GROUP_INITIAL_ROWS, "0").rows.map((row) => row.id);
  const initial = visibleIds();
  source[0]!.running = true;
  assert.deepEqual(visibleIds(), initial);

  source[1]!.runningSubagentCount = 1;
  source[7]!.running = true;
  assert.deepEqual(visibleIds(), [...initial, "7"]);
  source[7]!.running = false;
  assert.deepEqual(visibleIds(), initial);
});
it("retains pinned, provisional and active conversations beyond the workspace window", () => {
  const source = rows();
  const pinned = source[10],
    blank = source[11],
    running = source[12],
    parent = source[13];
  assert.ok(pinned && blank && running && parent);
  pinned.pinned = true;
  blank.blank = true;
  running.running = true;
  parent.runningSubagentCount = 1;
  const result = sidebarWindow(source, 5);
  assert.deepEqual(
    result.rows.map((row) => row.id),
    ["0", "1", "2", "3", "4", "10", "11", "12", "13"],
  );
  assert.equal(result.hiddenCount, 31);
  const shortProject = sidebarWindow([pinned, running, ...rows().slice(0, 2)], 5);
  assert.equal(shortProject.ordinaryCount, 2);
  assert.equal(shortProject.rows.length, 4);

  const withoutKeepPinned = sidebarWindow(source, 5, undefined, undefined, { keepPinned: false });
  assert.deepEqual(
    withoutKeepPinned.rows.map((row) => row.id),
    ["0", "1", "2", "3", "4", "11", "12", "13"],
  );
  assert.equal(withoutKeepPinned.hiddenCount, 32);
});

it("extends a presentation window by ten without mutating the catalog order", () => {
  const source = rows();
  const before = structuredClone(source);
  assert.equal(sidebarWindow(source, 15).rows.length, 15);
  assert.deepEqual(source, before);
  assert.equal(sidebarWindow(source, 50).hiddenCount, 0);
  assert.deepEqual(sidebarWindow([], 5), { rows: [], hiddenCount: 0, ordinaryCount: 0 });
});

it("does not keep a Recent expand button for catalog pages with no hidden Recent rows", () => {
  assert.equal(sessionGroupCanExpand(0, true, true), false);
  assert.equal(sessionGroupCanExpand(2, true, true), true);
  assert.equal(sessionGroupCanExpand(0, true, false), true);
  assert.equal(sessionGroupCanExpand(0, false, false), false);
});

it("prefetches one catalog page when an expanded Recent window has no hidden row", () => {
  assert.equal(recentShouldPrefetchPage(0, true, true, true), true);
  assert.equal(recentShouldPrefetchPage(0, true, true, false), false);
  assert.equal(recentShouldPrefetchPage(2, true, true, true), false);
  assert.equal(recentShouldPrefetchPage(0, true, false, true), false);
});

it("keys Recent prefetches with unfiltered catalog progress", () => {
  const snapshot = (ids: string[]): CatalogPaginationSnapshot => ({
    ids,
    hasMore: true,
    headRefreshRevision: 1,
  });
  assert.notEqual(
    catalogPaginationKey(snapshot(["local-1"])),
    catalogPaginationKey(snapshot(["local-1", "remote-1"])),
  );
});

it("keeps a manual Recent continuation after the automatic page budget", () => {
  assert.equal(recentCanContinue(RECENT_AUTO_PREFETCH_PAGE_LIMIT - 1, null), false);
  assert.equal(recentCanContinue(RECENT_AUTO_PREFETCH_PAGE_LIMIT, null), true);
  assert.equal(recentCanContinue(0, "more"), true);
  assert.equal(recentCanContinue(1, null, true), true);
});

it("does not request workspace auto-fill when active conversations keep 5 loaded rows full", () => {
  const five = rows().slice(0, GROUP_INITIAL_ROWS);
  assert.equal(needsWorkspaceHistoryFill(five), false);

  // Sending a message turns a loaded conversation running (dropping sidebarWindow's
  // ordinaryCount from 5 to 4), which must not trigger automatic workspace paging.
  five[0]!.running = true;
  assert.equal(sidebarWindow(five, GROUP_INITIAL_ROWS).ordinaryCount, GROUP_INITIAL_ROWS - 1);
  assert.equal(needsWorkspaceHistoryFill(five), false);

  five[1]!.runningSubagentCount = 1;
  assert.equal(needsWorkspaceHistoryFill(five), false);

  const withPending = [
    ...five.slice(0, GROUP_INITIAL_ROWS - 1),
    { ...five[GROUP_INITIAL_ROWS - 1]!, pendingInteraction: "approval" },
  ];
  assert.equal(sidebarWindow(withPending, GROUP_INITIAL_ROWS).ordinaryCount, 2);
  assert.equal(needsWorkspaceHistoryFill(withPending), false);

  const fourPlusBlank = [
    ...rows().slice(0, GROUP_INITIAL_ROWS - 1),
    { blank: true, pinned: false },
  ];
  assert.equal(needsWorkspaceHistoryFill(fourPlusBlank), true);

  const fourPlusPinned = [
    ...rows().slice(0, GROUP_INITIAL_ROWS - 1),
    { blank: false, pinned: true },
  ];
  assert.equal(needsWorkspaceHistoryFill(fourPlusPinned), true);
  assert.equal(
    needsWorkspaceHistoryFill(fourPlusPinned, GROUP_INITIAL_ROWS, { keepPinned: false }),
    false,
  );

  assert.equal(needsWorkspaceHistoryFill([]), true);
  assert.equal(needsWorkspaceHistoryFill([], 0), false);
});

const workspaces = () => ["a", "b", "c", "d", "e", "f", "g"].map((key) => ({ key }));

it("shows the leading Workspaces and hides the rest by default", () => {
  const result = workspaceWindow(workspaces(), WORKSPACE_INITIAL_ROWS, new Set());
  assert.deepEqual(
    result.rows.map((row) => row.key),
    ["a", "b", "c", "d", "e"],
  );
  assert.equal(result.hiddenCount, 2);
});
it("keeps the initial Workspace window stable when selecting a visible Workspace or Recents", () => {
  const source = workspaces();
  for (const key of ["a", undefined, "e", undefined]) {
    const result = workspaceWindow(
      source,
      WORKSPACE_INITIAL_ROWS,
      new Set(key === undefined ? [] : [key]),
    );
    assert.deepEqual(
      result.rows.map((row) => row.key),
      ["a", "b", "c", "d", "e"],
    );
    assert.equal(result.hiddenCount, 2);
  }
});
it("keeps a Workspace outside the initial window reachable in its original position", () => {
  const result = workspaceWindow(workspaces(), WORKSPACE_INITIAL_ROWS, new Set(["g"]));
  assert.deepEqual(
    result.rows.map((row) => row.key),
    ["a", "b", "c", "d", "e", "g"],
  );
  assert.equal(result.hiddenCount, 1);
});
it("reveals a hidden Workspace without adding unrelated rows for a visible current Workspace", () => {
  const result = workspaceWindow(workspaces(), WORKSPACE_INITIAL_ROWS, new Set(["b", "g"]));
  assert.deepEqual(
    result.rows.map((row) => row.key),
    ["a", "b", "c", "d", "e", "g"],
  );
  assert.equal(result.hiddenCount, 1);
});
it("leaves a short Workspace list completely visible", () => {
  assert.deepEqual(workspaceWindow(workspaces().slice(0, 3), WORKSPACE_INITIAL_ROWS, new Set()), {
    rows: workspaces().slice(0, 3),
    hiddenCount: 0,
  });
  assert.deepEqual(workspaceWindow([], WORKSPACE_INITIAL_ROWS, new Set()), {
    rows: [],
    hiddenCount: 0,
  });
});

const recentRow = (
  id: string,
  updatedAt: number,
  overrides: Partial<{
    blank: boolean;
    pinned: boolean;
    running: boolean;
    runningSubagentCount: number;
    pendingInteraction: string;
  }> = {},
) => ({
  id,
  updatedAt,
  blank: false,
  pinned: false,
  running: false,
  runningSubagentCount: 0,
  ...overrides,
});

it("keeps the same Recent slots while prioritizing active conversations", () => {
  const sessions = Array.from({ length: 7 }, (_, i) => recentRow(String(i), 100 - i));
  const visible = () =>
    recentSidebarWindow(sessions, [], GROUP_INITIAL_ROWS, "0").entries.map((entry) =>
      entry.kind === "session" ? entry.node.id : entry.room.roomId,
    );
  const initial = ["0", "1", "2", "3", "4"];
  assert.deepEqual(visible(), initial);
  sessions[0]!.running = true;
  assert.deepEqual(visible(), initial);
  sessions[3]!.pendingInteraction = "approval";
  sessions[6]!.runningSubagentCount = 1;
  assert.deepEqual(visible(), ["3", "0", "6", "1", "2", "4"]);
  sessions[0]!.running = false;
  delete sessions[3]!.pendingInteraction;
  sessions[6]!.runningSubagentCount = 0;
  assert.deepEqual(visible(), initial);
});

it("orders pending and running Recents before ordinary rows, including group members and descendants", () => {
  const child = recentRow("child", 20, { running: true });
  const sessions = [
    recentRow("new", 1000),
    recentRow("pending-new", 80, { pendingInteraction: "question" }),
    recentRow("pending-old", 30, { pendingInteraction: "approval" }),
    {
      ...recentRow("parent", 50),
      tree: {
        children: [child],
        descendantIds: [child.id],
        activity: { running: 1, pendingInteraction: 0 },
      },
    },
    recentRow("hidden-member", 40, { pendingInteraction: "question" }),
    recentRow("running", 60, { runningSubagentCount: 1 }),
    { ...recentRow("archived", 900, { running: true }), archived: true },
  ];
  const rooms = [
    {
      roomId: "room",
      updatedAt: 70,
      memberThreadIds: ["hidden-member"],
      hiddenMemberThreadIds: ["hidden-member"],
    },
  ];
  const result = recentSidebarWindow(sessions, rooms, 10);
  assert.deepEqual(
    result.entries.map((entry) =>
      entry.kind === "group" ? `group:${entry.room.roomId}` : entry.node.id,
    ),
    ["pending-new", "group:room", "pending-old", "running", "parent", "new", "archived"],
  );
});

it("prioritizes every room containing an active shared member without duplicating its row", () => {
  const sessions = [
    recentRow("ordinary", 1000),
    recentRow("shared", 100, { pendingInteraction: "approval" }),
  ];
  const rooms = [
    { roomId: "first", updatedAt: 300, memberThreadIds: ["shared"] },
    {
      roomId: "second",
      updatedAt: 200,
      memberThreadIds: ["shared"],
      hiddenMemberThreadIds: ["shared"],
    },
  ];
  const { entries } = recentSidebarWindow(sessions, rooms, 10);
  assert.deepEqual(
    entries.map((entry) =>
      entry.kind === "group"
        ? [entry.room.roomId, entry.members.map((member) => member.id), entry.updatedAt]
        : [entry.node.id],
    ),
    [["first", ["shared"], 300], ["second", [], 200], ["ordinary"]],
  );
});

it("counts each group chat and all its members as one Recent slot so standalone chats stay visible", () => {
  const sessions = [
    recentRow("g1-m1", 990),
    recentRow("g1-m2", 980),
    recentRow("g1-m3", 970),
    recentRow("g1-m4", 960),
    recentRow("g1-m5", 950),
    recentRow("g1-m6", 940),
    recentRow("g2-m1", 890),
    recentRow("g2-m2", 880),
    recentRow("g2-m3", 870),
    recentRow("solo-1", 800),
    recentRow("solo-2", 790),
    recentRow("solo-3", 780),
    recentRow("solo-4", 770),
  ];
  const rooms = [
    {
      roomId: "room-new",
      updatedAt: 1000,
      memberThreadIds: ["g1-m1", "g1-m2", "g1-m3", "g1-m4", "g1-m5", "g1-m6"],
    },
    {
      roomId: "room-old",
      updatedAt: 900,
      memberThreadIds: ["g2-m1", "g2-m2", "g2-m3"],
    },
  ];

  const initial = recentSidebarWindow(sessions, rooms, GROUP_INITIAL_ROWS);
  assert.deepEqual(
    initial.entries.map((entry) =>
      entry.kind === "group"
        ? `group:${entry.room.roomId}(${entry.members.map((m) => m.id).join(",")})`
        : `session:${entry.node.id}`,
    ),
    [
      "group:room-new(g1-m1,g1-m2,g1-m3,g1-m4,g1-m5,g1-m6)",
      "group:room-old(g2-m1,g2-m2,g2-m3)",
      "session:solo-1",
      "session:solo-2",
      "session:solo-3",
    ],
  );
  assert.equal(initial.hiddenCount, 1);
  assert.equal(initial.ordinaryCount, 6);

  const expanded = recentSidebarWindow(sessions, rooms, GROUP_INITIAL_ROWS + 10);
  assert.equal(expanded.entries.length, 6);
  assert.equal(expanded.hiddenCount, 0);
});

it("keeps hidden groups collapsed with their members until expanded, unless active or selected", () => {
  const sessions = [
    recentRow("solo-1", 1000),
    recentRow("solo-2", 990),
    recentRow("solo-3", 980),
    recentRow("solo-4", 970),
    recentRow("solo-5", 960),
    recentRow("old-m1", 500),
    recentRow("old-m2", 490),
  ];
  const rooms = [{ roomId: "room-old", updatedAt: 510, memberThreadIds: ["old-m1", "old-m2"] }];

  const collapsed = recentSidebarWindow(sessions, rooms, GROUP_INITIAL_ROWS);
  assert.equal(collapsed.entries.length, 5);
  assert.equal(collapsed.hiddenCount, 1);

  const selectedMember = recentSidebarWindow(sessions, rooms, GROUP_INITIAL_ROWS, "old-m2");
  assert.equal(selectedMember.entries.length, 6);
  assert.equal(selectedMember.hiddenCount, 0);
  const revealedGroup = selectedMember.entries[5];
  assert.equal(revealedGroup?.kind, "group");
  if (revealedGroup?.kind === "group") {
    assert.deepEqual(
      revealedGroup.members.map((m) => m.id),
      ["old-m1", "old-m2"],
    );
  }

  const runningSessions = sessions.map((s) => (s.id === "old-m1" ? { ...s, running: true } : s));
  const activeGroup = recentSidebarWindow(runningSessions, rooms, GROUP_INITIAL_ROWS);
  assert.equal(activeGroup.entries.length, 6);
  assert.equal(activeGroup.hiddenCount, 0);
});

it("falls back to standalone session counting when group rooms are hidden or empty", () => {
  const sessions = [
    recentRow("m1", 600),
    recentRow("m2", 500),
    recentRow("m3", 400),
    recentRow("s1", 300),
    recentRow("s2", 200),
    recentRow("s3", 100),
  ];
  const result = recentSidebarWindow(sessions, [], GROUP_INITIAL_ROWS);
  assert.deepEqual(
    result.entries.map((entry) => (entry.kind === "session" ? entry.node.id : entry.room.roomId)),
    ["m1", "m2", "m3", "s1", "s2"],
  );
  assert.equal(result.hiddenCount, 1);
});

it("orders a group by its latest member activity and preserves groups with no loaded members", () => {
  const sessions = [recentRow("solo-1", 1000), recentRow("g1-m1", 1100)];
  const rooms = [
    { roomId: "room-bumped", updatedAt: 900, memberThreadIds: ["g1-m1"] },
    { roomId: "room-empty", updatedAt: 950, memberThreadIds: ["unloaded-m1"] },
  ];
  const result = recentSidebarWindow(sessions, rooms, GROUP_INITIAL_ROWS);
  assert.deepEqual(
    result.entries.map((entry) =>
      entry.kind === "group"
        ? `g:${entry.room.roomId}:${entry.members.length}`
        : `s:${entry.node.id}`,
    ),
    ["g:room-bumped:1", "s:solo-1", "g:room-empty:0"],
  );
});

it("hides hiddenMemberThreadIds (including pinned members) from Recent member rows while keeping activity and recency", () => {
  const sessions = [
    recentRow("solo-1", 1000),
    recentRow("solo-2", 990),
    recentRow("solo-3", 980),
    recentRow("solo-4", 970),
    recentRow("solo-5", 960),
    recentRow("g-hidden-running", 1200, { running: true }),
    recentRow("g-hidden-pinned", 800, { pinned: true }),
    recentRow("g-visible", 700),
  ];
  const rooms = [
    {
      roomId: "room-mix",
      updatedAt: 500,
      memberThreadIds: ["g-hidden-running", "g-hidden-pinned", "g-visible"],
      hiddenMemberThreadIds: ["g-hidden-running", "g-hidden-pinned"],
    },
    {
      roomId: "room-all-hidden",
      updatedAt: 995,
      memberThreadIds: ["hidden-only"],
      hiddenMemberThreadIds: ["hidden-only"],
    },
  ];
  const allSessions = [...sessions, recentRow("hidden-only", 996, { pinned: true })];

  const result = recentSidebarWindow(allSessions, rooms, GROUP_INITIAL_ROWS);
  assert.equal(result.entries[0]?.kind, "group");
  if (result.entries[0]?.kind === "group") {
    assert.equal(result.entries[0].room.roomId, "room-mix");
    assert.equal(result.entries[0].updatedAt, 1200);
    assert.deepEqual(
      result.entries[0].members.map((m) => m.id),
      ["g-visible"],
    );
  }
  const allHiddenEntry = result.entries.find(
    (entry) => entry.kind === "group" && entry.room.roomId === "room-all-hidden",
  );
  assert.ok(allHiddenEntry && allHiddenEntry.kind === "group");
  assert.deepEqual(allHiddenEntry.members, []);
  assert.equal(allHiddenEntry.updatedAt, 996);
  assert.equal(
    result.entries.some((entry) => entry.kind === "session" && entry.node.id === "g-hidden-pinned"),
    false,
  );
  assert.equal(
    result.entries.some((entry) => entry.kind === "session" && entry.node.id === "hidden-only"),
    false,
  );

  // Even when a hidden member is beyond limit, running or targeting it keeps the room visible without exposing the hidden row.
  const quietSessions = [
    recentRow("solo-1", 1000),
    recentRow("solo-2", 990),
    recentRow("solo-3", 980),
    recentRow("solo-4", 970),
    recentRow("solo-5", 960),
    recentRow("deep-hidden", 400),
  ];
  const deepRooms = [
    {
      roomId: "room-deep",
      updatedAt: 410,
      memberThreadIds: ["deep-hidden"],
      hiddenMemberThreadIds: ["deep-hidden"],
    },
  ];
  const targeted = recentSidebarWindow(quietSessions, deepRooms, GROUP_INITIAL_ROWS, "deep-hidden");
  assert.equal(targeted.entries.length, 6);
  const deepEntry = targeted.entries[5];
  assert.ok(deepEntry && deepEntry.kind === "group");
  assert.deepEqual(deepEntry.members, []);
});

it("collects hidden group member ids across rooms and keeps pinned or explicitly visible threads", () => {
  const hidden = collectHiddenGroupMemberIds([
    {
      memberThreadIds: ["t-hidden", "t-shared", "t-visible"],
      hiddenMemberThreadIds: ["t-hidden", "t-shared"],
    },
    {
      memberThreadIds: ["t-shared"],
      hiddenMemberThreadIds: [],
    },
  ]);
  assert.deepEqual([...hidden], ["t-hidden"]);

  const filtered = filterVisibleSidebarSessions(
    [
      recentRow("t-hidden", 100),
      recentRow("t-hidden-pinned", 100, { pinned: true }),
      recentRow("t-shared", 100),
    ],
    new Set(["t-hidden", "t-hidden-pinned"]),
  );
  assert.deepEqual(
    filtered.map((row) => row.id),
    ["t-hidden-pinned", "t-shared"],
  );
});

it("prunes nested hidden group members and promotes visible non-member descendants in Recents", () => {
  // Tree 1: standalone parent -> hidden running group child -> visible standalone grandchild
  const grandchild = {
    ...recentRow("solo-grandchild", 700),
    tree: {
      depth: 2,
      parentId: "g-nested-hidden",
      children: [],
      descendantIds: [],
      descendantCount: 0,
      activity: { running: 0, pendingInteraction: 0, completed: 0 },
      updatedAt: 700,
    },
  };
  const nestedHiddenChild = {
    ...recentRow("g-nested-hidden", 1300, { running: true }),
    tree: {
      depth: 1,
      parentId: "solo-parent",
      children: [grandchild],
      descendantIds: ["solo-grandchild"],
      descendantCount: 1,
      activity: { running: 0, pendingInteraction: 0, completed: 0 },
      updatedAt: 1300,
    },
  };
  const standaloneParent = {
    ...recentRow("solo-parent", 600),
    tree: {
      depth: 0,
      parentId: null,
      children: [nestedHiddenChild],
      descendantIds: ["g-nested-hidden", "solo-grandchild"],
      descendantCount: 2,
      activity: { running: 1, pendingInteraction: 0, completed: 0 },
      updatedAt: 1300,
    },
  };

  // Tree 2: hidden group root -> visible standalone child
  const promotedChild = {
    ...recentRow("solo-child-of-hidden-root", 850),
    tree: {
      depth: 1,
      parentId: "g-hidden-root",
      children: [],
      descendantIds: [],
      descendantCount: 0,
      activity: { running: 0, pendingInteraction: 0, completed: 0 },
      updatedAt: 850,
    },
  };
  const hiddenRoot = {
    ...recentRow("g-hidden-root", 500),
    tree: {
      depth: 0,
      parentId: null,
      children: [promotedChild],
      descendantIds: ["solo-child-of-hidden-root"],
      descendantCount: 1,
      activity: { running: 0, pendingInteraction: 0, completed: 0 },
      updatedAt: 850,
    },
  };

  const rooms = [
    {
      roomId: "room-nested",
      updatedAt: 400,
      memberThreadIds: ["g-nested-hidden", "g-hidden-root"],
      hiddenMemberThreadIds: ["g-nested-hidden", "g-hidden-root"],
    },
  ];

  const result = recentSidebarWindow([standaloneParent, hiddenRoot], rooms, GROUP_INITIAL_ROWS);
  assert.deepEqual(
    result.entries.map((entry) =>
      entry.kind === "group"
        ? `g:${entry.room.roomId}:${entry.updatedAt}:[${entry.members.map((m) => m.id).join(",")}]`
        : `s:${entry.node.id}:${entry.updatedAt}:[${entry.node.tree?.descendantIds.join(",") ?? ""}]`,
    ),
    [
      "g:room-nested:1300:[]",
      "s:solo-child-of-hidden-root:850:[]",
      "s:solo-parent:700:[solo-grandchild]",
    ],
  );
  const parentEntry = result.entries.find(
    (entry) => entry.kind === "session" && entry.node.id === "solo-parent",
  );
  assert.ok(parentEntry && parentEntry.kind === "session");
  assert.deepEqual(
    parentEntry.node.tree?.children?.map((c) => c.id),
    ["solo-grandchild"],
  );
  assert.equal(parentEntry.node.tree?.children?.[0]?.tree?.depth, 1);
  assert.equal(parentEntry.node.tree?.children?.[0]?.tree?.parentId, "solo-parent");
  assert.equal(parentEntry.node.tree?.activity.running, 0);

  const promotedEntry = result.entries.find(
    (entry) => entry.kind === "session" && entry.node.id === "solo-child-of-hidden-root",
  );
  assert.ok(promotedEntry && promotedEntry.kind === "session");
  assert.equal(promotedEntry.node.tree?.depth, 0);
  assert.equal(promotedEntry.node.tree?.parentId, null);
});

it("triggers server pagination when expanding Recents crosses the paginated Codex/remote watermark", () => {
  const codex20 = Array.from({ length: 20 }, (_, i) => ({
    id: `codex-${i}`,
    updatedAt: 1000 - i * 10,
    blank: false,
    harnessId: "codex",
  }));
  const ext60 = Array.from({ length: 60 }, (_, i) => ({
    id: `ext-${i}`,
    updatedAt: 995 - i * 10,
    blank: false,
    harnessId: "antigravity",
  }));
  const watermark = recentPaginatedCatalogWatermark(
    [
      ...codex20,
      ...ext60,
      { id: "pinned-old", updatedAt: 50, blank: false, harnessId: "codex" },
      { id: "parent-old", updatedAt: 60, blank: false, harnessId: "codex" },
      { id: "archived-old", updatedAt: 70, blank: false, harnessId: "codex" },
    ],
    {
      excludedIds: new Set(["pinned-old"]),
      archivedIds: new Set(["archived-old"]),
      archivedFilter: "default",
      parentIds: new Set(["parent-old"]),
    },
  );
  assert.equal(watermark, 810);

  // Under archivedFilter="show", separate live/archived branches take the newest tail so
  // older archived rows cannot pull the live watermark into the distant past.
  const showWatermark = recentPaginatedCatalogWatermark(
    [
      ...codex20,
      { id: "archived-old", updatedAt: 70, blank: false, harnessId: "codex" },
      { id: "remote-1", updatedAt: 850, blank: false, remote: { hostId: "peer-1" } },
    ],
    {
      excludedIds: new Set(),
      archivedIds: new Set(["archived-old"]),
      archivedFilter: "show",
      parentIds: new Set(),
    },
  );
  assert.equal(showWatermark, 850);

  const rowsForWindow = [
    ...codex20.map((s) => recentRow(s.id, s.updatedAt)),
    ...ext60.map((s) => recentRow(s.id, s.updatedAt)),
    recentRow("running-old", 100, { running: true }),
  ];
  assert.equal(recentExpandCrossesWatermark(rowsForWindow, [], 15, watermark), false);
  assert.equal(recentExpandCrossesWatermark(rowsForWindow, [], 45, watermark), true);
  assert.equal(recentExpandCrossesWatermark(rowsForWindow, [], 15, undefined), true);
});

it("keeps the Recents watermark stable when a room inside the window becomes active", () => {
  // Recency order: solo-0 (1000), room-1 (950), solo-1 (900), solo-2 (800), solo-3 (200).
  // With limit 2 the room is inside the window in every case below and solo-3 stays hidden.
  const rooms = [
    {
      roomId: "room-1",
      updatedAt: 900,
      memberThreadIds: ["g-visible", "g-hidden"],
      hiddenMemberThreadIds: ["g-hidden"],
    },
  ];
  type Activity = Parameters<typeof recentRow>[2];
  const crosses = (visible: Activity, hidden: Activity, watermark: number): boolean =>
    recentExpandCrossesWatermark(
      [
        recentRow("solo-0", 1000),
        recentRow("g-visible", 930, visible),
        recentRow("g-hidden", 950, hidden),
        recentRow("solo-1", 900),
        recentRow("solo-2", 800),
        recentRow("solo-3", 200),
      ],
      rooms,
      2,
      watermark,
    );

  // An idle room is an ordinary entry: its own recency (950) decides whether the window crosses.
  assert.equal(crosses({}, {}, 940), false);
  assert.equal(crosses({}, {}, 960), true);
  // A running room still occupies the second slot even when sorted ahead of solo-0.
  assert.equal(crosses({ running: true }, {}, 940), false);
  for (const activity of [
    { running: true },
    { runningSubagentCount: 1 },
    { pendingInteraction: "approval" },
    { blank: true },
  ]) {
    assert.equal(crosses({}, activity, 940), false);
    assert.equal(crosses({}, activity, 960), true);
  }
});

it("hides sessions marked showInSidebar: false from Recents and unified sidebar sets while keeping pinned rows", () => {
  const hiddenMeta = collectHiddenMetadataSessionIds({
    "sched-1": { projectionValues: { sessionListMetadata: { showInSidebar: false } } },
    "sched-pinned": { projectionValues: { sessionListMetadata: { showInSidebar: false } } },
    "normal-1": { projectionValues: { sessionListMetadata: { showInSidebar: true } } },
  });
  assert.deepEqual([...hiddenMeta].sort(), ["sched-1", "sched-pinned"]);

  const unified = collectHiddenSidebarSessionIds(
    [{ memberThreadIds: ["g-1"], hiddenMemberThreadIds: ["g-1"] }],
    {
      "sched-1": { projectionValues: { sessionListMetadata: { showInSidebar: false } } },
    },
  );
  assert.deepEqual([...unified].sort(), ["g-1", "sched-1"]);

  const sessions = [
    {
      id: "normal-1",
      blank: false,
      pinned: false,
      running: false,
      runningSubagentCount: 0,
      updatedAt: 300,
    },
    {
      id: "sched-1",
      blank: false,
      pinned: false,
      running: false,
      runningSubagentCount: 0,
      updatedAt: 200,
    },
    {
      id: "sched-pinned",
      blank: false,
      pinned: true,
      running: false,
      runningSubagentCount: 0,
      updatedAt: 100,
    },
  ];
  const recent = recentSidebarWindow(sessions, [], 10, undefined, undefined, hiddenMeta);
  assert.deepEqual(
    recent.entries.map((entry) => (entry.kind === "session" ? entry.node.id : entry.room.roomId)),
    ["normal-1", "sched-pinned"],
  );
});

it("keeps showInSidebar: false members hidden when groupRooms is empty, and reveals them immediately when toggled visible in a room", () => {
  const byId = {
    "member-1": { projectionValues: { sessionListMetadata: { showInSidebar: false } } },
    "sched-1": {
      projectionValues: {
        sessionListMetadata: {
          showInSidebar: false,
          scheduleRef: { scheduleId: "s1", runId: "r1", runNumber: 1 },
        },
      },
    },
  };

  // Group Chats sidebar switch OFF (rooms = []): metadata still hides both threads.
  const whenGroupsHidden = collectSidebarHiddenSets([], byId, false);
  assert.deepEqual([...whenGroupsHidden.all].sort(), ["member-1", "sched-1"]);
  assert.deepEqual([...whenGroupsHidden.metadata].sort(), ["member-1", "sched-1"]);

  // Member toggled to showInSidebar: true in a room before catalog refresh: immediately visible,
  // while schedule-owned hidden thread remains hidden.
  const roomsWithVisibleMember = [
    { memberThreadIds: ["member-1", "sched-1"], hiddenMemberThreadIds: [] },
  ];
  const afterToggle = collectSidebarHiddenSets(roomsWithVisibleMember, byId, false);
  assert.deepEqual([...afterToggle.all], ["sched-1"]);
  assert.deepEqual([...afterToggle.metadata], ["sched-1"]);
  assert.deepEqual([...collectHiddenSidebarSessionIds(roomsWithVisibleMember, byId)], ["sched-1"]);
});
