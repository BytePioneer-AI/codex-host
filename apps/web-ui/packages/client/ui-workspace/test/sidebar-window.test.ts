import assert from "node:assert/strict";
import { it } from "node:test";
import {
  collectHiddenGroupMemberIds,
  filterVisibleSidebarSessions,
  GROUP_INITIAL_ROWS,
  recentDragOrder,
  recentEntryKey,
  recentExpandCrossesWatermark,
  recentPaginatedCatalogWatermark,
  recentSidebarWindow,
  sidebarWindow,
  WORKSPACE_INITIAL_ROWS,
  workspaceWindow,
} from "../src/client/rows/sidebar-window.ts";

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
it("retains pinned, provisional and active conversations outside the ordinary quota", () => {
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

it("counts idle group chats toward the Recents watermark but skips rooms with an active member", () => {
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
  // A room with an active member takes no ordinary slot, so solo-1 (900) bounds the window instead.
  assert.equal(crosses({ running: true }, {}, 940), true);
  for (const activity of [
    { running: true },
    { runningSubagentCount: 1 },
    { pendingInteraction: "approval" },
    { blank: true },
  ]) {
    assert.equal(crosses({}, activity, 940), true);
  }
});

it("applies manual drag order within each Recents active-priority bucket while keeping active conversations pinned on top", () => {
  const sessions = [
    recentRow("run-a", 200, { running: true }),
    recentRow("run-b", 100, { running: true }),
    recentRow("idle-1", 500),
    recentRow("idle-2", 400),
    recentRow("idle-3", 300),
  ];
  const rooms = [{ roomId: "grp-1", updatedAt: 450, memberThreadIds: [] }];

  // Initial order: active bucket [run-a, run-b], ordinary bucket [idle-1, grp-1, idle-2, idle-3]
  const initial = recentSidebarWindow(sessions, rooms, 10);
  assert.deepEqual(
    initial.entries.map((entry) => recentEntryKey(entry)),
    ["s:run-a", "s:run-b", "s:idle-1", "g:grp-1", "s:idle-2", "s:idle-3"],
  );

  // Drag idle-3 before idle-1 inside the ordinary bucket
  const candidates = initial.entries.map((entry) => ({
    key: recentEntryKey(entry),
    priority: entry.priority,
    blank: entry.kind === "session" ? entry.node.blank : false,
  }));
  const orderAfterIdleDrag = recentDragOrder(
    candidates,
    [],
    { key: "s:idle-3", priority: 2 },
    { key: "s:idle-1", half: "before" },
  );
  assert.ok(orderAfterIdleDrag);

  // Drag run-b before run-a inside the active running bucket; ordinary order must be preserved
  const afterIdle = recentSidebarWindow(sessions, rooms, 10, undefined, undefined, {
    manualOrder: orderAfterIdleDrag,
  });
  const afterIdleCandidates = afterIdle.entries.map((entry) => ({
    key: recentEntryKey(entry),
    priority: entry.priority,
    blank: entry.kind === "session" ? entry.node.blank : false,
  }));
  const orderAfterBothDrags = recentDragOrder(
    afterIdleCandidates,
    orderAfterIdleDrag,
    { key: "s:run-b", priority: 1 },
    { key: "s:run-a", half: "before" },
  );
  assert.ok(orderAfterBothDrags);

  const reordered = recentSidebarWindow(sessions, rooms, 10, undefined, undefined, {
    manualOrder: orderAfterBothDrags,
  });
  assert.deepEqual(
    reordered.entries.map((entry) => recentEntryKey(entry)),
    ["s:run-b", "s:run-a", "s:idle-3", "s:idle-1", "g:grp-1", "s:idle-2"],
  );

  // Cross-bucket drag (ordinary onto running) is rejected so active-first ordering stays intact
  assert.equal(
    recentDragOrder(
      afterIdleCandidates,
      orderAfterBothDrags,
      { key: "s:idle-2", priority: 2 },
      { key: "s:run-a", half: "before" },
    ),
    undefined,
  );

  // If idle-2 starts running, it automatically floats into the running bucket; when it settles
  // back to ordinary, it returns to its saved manual position after grp-1.
  const promoted = recentSidebarWindow(
    sessions.map((s) => (s.id === "idle-2" ? { ...s, running: true } : s)),
    rooms,
    10,
    undefined,
    undefined,
    { manualOrder: orderAfterBothDrags },
  );
  assert.deepEqual(
    promoted.entries.map((entry) => recentEntryKey(entry)),
    ["s:run-b", "s:run-a", "s:idle-2", "s:idle-3", "s:idle-1", "g:grp-1"],
  );

  // Brand-new unranked entry (newer than manually ordered rows) surfaces at top of its bucket
  // while older unranked overflow entries stay below manually ordered rows.
  const withNewAndOld = recentSidebarWindow(
    [...sessions, recentRow("brand-new", 900), recentRow("older-overflow", 50)],
    rooms,
    10,
    undefined,
    undefined,
    { manualOrder: orderAfterBothDrags },
  );
  assert.deepEqual(
    withNewAndOld.entries.map((entry) => recentEntryKey(entry)),
    [
      "s:run-b",
      "s:run-a",
      "s:brand-new",
      "s:idle-3",
      "s:idle-1",
      "g:grp-1",
      "s:idle-2",
      "s:older-overflow",
    ],
  );

  // Dragging a group room before a standalone session works symmetrically.
  const orderAfterGroupDrag = recentDragOrder(
    afterIdleCandidates,
    orderAfterBothDrags,
    { key: "g:grp-1", priority: 2 },
    { key: "s:idle-3", half: "before" },
  );
  assert.ok(orderAfterGroupDrag);
  const afterGroup = recentSidebarWindow(sessions, rooms, 10, undefined, undefined, {
    manualOrder: orderAfterGroupDrag,
  });
  assert.deepEqual(
    afterGroup.entries.map((entry) => recentEntryKey(entry)),
    ["s:run-b", "s:run-a", "g:grp-1", "s:idle-3", "s:idle-1", "s:idle-2"],
  );

  // Reordering two active rows that already exist inside a larger manualOrder splices them
  // in-place without overtaking unrelated ordinary entries ranked ahead of them.
  const inPlaceActiveOrder = recentDragOrder(
    [
      { key: "s:idle-1", priority: 1 },
      { key: "s:idle-2", priority: 1 },
      { key: "s:idle-3", priority: 2 },
    ],
    ["s:idle-3", "s:idle-1", "s:idle-2"],
    { key: "s:idle-2", priority: 1 },
    { key: "s:idle-1", half: "before" },
  );
  assert.deepEqual(inPlaceActiveOrder, ["s:idle-3", "s:idle-2", "s:idle-1"]);
});

it("keeps intermediate unranked overflow rows below manual order when dragging an older targeted or expanded row", () => {
  const sessions = Array.from({ length: 12 }, (_, idx) =>
    recentRow(`s-${idx + 1}`, 1200 - idx * 100),
  );

  // s-10 is targeted while limit=5, so visible rows are [s-1..s-5, s-10] with s-6..s-9 hidden.
  const initial = recentSidebarWindow(sessions, [], GROUP_INITIAL_ROWS, "s-10");
  assert.deepEqual(
    initial.entries.map((entry) => recentEntryKey(entry)),
    ["s:s-1", "s:s-2", "s:s-3", "s:s-4", "s:s-5", "s:s-10"],
  );

  // Dragging s-10 before s-1 must NOT cause hidden s-6..s-9 (newer than s-10, older than s-1)
  // to jump above the manually ordered entries.
  const orderAfterDrag = recentDragOrder(
    initial.entries.map((entry) => ({ key: recentEntryKey(entry), priority: entry.priority })),
    [],
    { key: "s:s-10", priority: 2 },
    { key: "s:s-1", half: "before" },
  );
  assert.ok(orderAfterDrag);

  const afterDrag = recentSidebarWindow(sessions, [], GROUP_INITIAL_ROWS, "s-10", undefined, {
    manualOrder: orderAfterDrag,
  });
  assert.deepEqual(
    afterDrag.entries.map((entry) => recentEntryKey(entry)),
    ["s:s-10", "s:s-1", "s:s-2", "s:s-3", "s:s-4"],
  );

  // Expanding to show all 12 keeps s-6..s-9 cleanly below the manually ordered rows,
  // while a brand-new row (newer than s-1) still rises to the top.
  const expanded = recentSidebarWindow(
    [...sessions, recentRow("brand-new", 1500)],
    [],
    15,
    "s-10",
    undefined,
    { manualOrder: orderAfterDrag },
  );
  assert.deepEqual(
    expanded.entries.map((entry) => recentEntryKey(entry)),
    [
      "s:brand-new",
      "s:s-10",
      "s:s-1",
      "s:s-2",
      "s:s-3",
      "s:s-4",
      "s:s-5",
      "s:s-6",
      "s:s-7",
      "s:s-8",
      "s:s-9",
      "s:s-11",
      "s:s-12",
    ],
  );
});

it("preserves hidden entry anchors when merging Recents drag order under a filtered view", () => {
  const saved = ["s:A", "s:X", "s:B", "s:Y", "s:E"];
  const visible = [
    { key: "s:A", priority: 2 as const },
    { key: "s:B", priority: 2 as const },
    { key: "s:E", priority: 2 as const },
  ];

  // Dragging B before A keeps untouched E after hidden X and Y.
  assert.deepEqual(
    recentDragOrder(visible, saved, { key: "s:B", priority: 2 }, { key: "s:A", half: "before" }),
    ["s:B", "s:A", "s:X", "s:Y", "s:E"],
  );

  // Dragging A after B keeps hidden X before B and hidden Y before E.
  assert.deepEqual(
    recentDragOrder(visible, saved, { key: "s:A", priority: 2 }, { key: "s:B", half: "after" }),
    ["s:X", "s:B", "s:A", "s:Y", "s:E"],
  );
});

it("uses manual Recents order when checking whether expansion crosses the server watermark", () => {
  const sessions = Array.from({ length: 20 }, (_, i) => recentRow(`s-${i + 1}`, 2000 - i * 100));
  const rooms = [{ roomId: "old-room", updatedAt: 50, memberThreadIds: [] }];

  // Without manual order, expanding to 15 stops at s-15 (600) and does not cross watermark 100.
  assert.equal(recentExpandCrossesWatermark(sessions, rooms, 15, 100), false);

  // With old-room manually dragged to the top, expanding to 15 includes old-room (50) <= 100.
  assert.equal(
    recentExpandCrossesWatermark(sessions, rooms, 15, 100, {
      manualOrder: ["g:old-room", "s:s-1"],
    }),
    true,
  );
});
