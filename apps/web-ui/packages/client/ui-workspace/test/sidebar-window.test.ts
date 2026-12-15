import { describe, expect, it } from "vitest";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { recentGroupRoomRows } from "../src/client/rows/project-group-rooms.ts";
import {
  collectHiddenGroupMemberIds,
  filterVisibleSidebarSessions,
  GROUP_INITIAL_ROWS,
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

/** Assert an entry is a session/group row and return it with narrowing applied. */
function sessionEntry<T>(entry: { kind: string } | undefined): T {
  expect(entry?.kind).toBe("session");
  if (entry === undefined) throw new Error("missing session entry");
  return entry as T;
}
function groupEntry<T>(entry: { kind: string } | undefined): T {
  expect(entry?.kind).toBe("group");
  if (entry === undefined) throw new Error("missing group entry");
  return entry as T;
}

it("keeps the current and search target visible without expanding all intervening history", () => {
  const result = sidebarWindow(rows(), 5, "38", "39");
  expect(result.rows.map((row) => row.id)).toEqual(["0", "1", "2", "3", "4", "38", "39"]);
  expect(result.hiddenCount).toBe(33);
});
it("selecting within the initial window does not reveal another row or duplicate the selection", () => {
  expect(sidebarWindow(rows(), 5, "2", "2").rows.length).toBe(5);
});
it("retains pinned, provisional and active conversations outside the ordinary quota", () => {
  const source = rows();
  const pinned = source[10],
    blank = source[11],
    running = source[12],
    parent = source[13];
  // Narrowing guard for the type checker, not a behavioural assertion.
  expect(pinned).toBeDefined();
  expect(blank).toBeDefined();
  expect(running).toBeDefined();
  expect(parent).toBeDefined();
  pinned.pinned = true;
  blank.blank = true;
  running.running = true;
  parent.runningSubagentCount = 1;
  const result = sidebarWindow(source, 5);
  expect(result.rows.map((row) => row.id)).toEqual([
    "0",
    "1",
    "2",
    "3",
    "4",
    "10",
    "11",
    "12",
    "13",
  ]);
  expect(result.hiddenCount).toBe(31);
  const shortProject = sidebarWindow([pinned, running, ...rows().slice(0, 2)], 5);
  expect(shortProject.ordinaryCount).toBe(2);
  expect(shortProject.rows.length).toBe(4);

  const withoutKeepPinned = sidebarWindow(source, 5, undefined, undefined, { keepPinned: false });
  expect(withoutKeepPinned.rows.map((row) => row.id)).toEqual([
    "0",
    "1",
    "2",
    "3",
    "4",
    "11",
    "12",
    "13",
  ]);
  expect(withoutKeepPinned.hiddenCount).toBe(32);
});

it("extends a presentation window by ten without mutating the catalog order", () => {
  const source = rows();
  const before = structuredClone(source);
  expect(sidebarWindow(source, 15).rows.length).toBe(15);
  expect(source).toEqual(before);
  expect(sidebarWindow(source, 50).hiddenCount).toBe(0);
  expect(sidebarWindow([], 5)).toEqual({ rows: [], hiddenCount: 0, ordinaryCount: 0 });
});

const workspaces = () => ["a", "b", "c", "d", "e", "f", "g"].map((key) => ({ key }));

it("shows the leading Workspaces and hides the rest by default", () => {
  const result = workspaceWindow(workspaces(), WORKSPACE_INITIAL_ROWS, new Set());
  expect(result.rows.map((row) => row.key)).toEqual(["a", "b", "c", "d", "e"]);
  expect(result.hiddenCount).toBe(2);
});
it("keeps the initial Workspace window stable when selecting a visible Workspace or Recents", () => {
  const source = workspaces();
  for (const key of ["a", undefined, "e", undefined]) {
    const result = workspaceWindow(
      source,
      WORKSPACE_INITIAL_ROWS,
      new Set(key === undefined ? [] : [key]),
    );
    expect(result.rows.map((row) => row.key)).toEqual(["a", "b", "c", "d", "e"]);
    expect(result.hiddenCount).toBe(2);
  }
});
it("keeps a Workspace outside the initial window reachable in its original position", () => {
  const result = workspaceWindow(workspaces(), WORKSPACE_INITIAL_ROWS, new Set(["g"]));
  expect(result.rows.map((row) => row.key)).toEqual(["a", "b", "c", "d", "e", "g"]);
  expect(result.hiddenCount).toBe(1);
});
it("reveals a hidden Workspace without adding unrelated rows for a visible current Workspace", () => {
  const result = workspaceWindow(workspaces(), WORKSPACE_INITIAL_ROWS, new Set(["b", "g"]));
  expect(result.rows.map((row) => row.key)).toEqual(["a", "b", "c", "d", "e", "g"]);
  expect(result.hiddenCount).toBe(1);
});
it("leaves a short Workspace list completely visible", () => {
  expect(workspaceWindow(workspaces().slice(0, 3), WORKSPACE_INITIAL_ROWS, new Set())).toEqual({
    rows: workspaces().slice(0, 3),
    hiddenCount: 0,
  });
  expect(workspaceWindow([], WORKSPACE_INITIAL_ROWS, new Set())).toEqual({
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
  expect(
    initial.entries.map((entry) =>
      entry.kind === "group"
        ? `group:${entry.room.roomId}(${entry.members.map((m) => m.id).join(",")})`
        : `session:${entry.node.id}`,
    ),
  ).toEqual([
    "group:room-new(g1-m1,g1-m2,g1-m3,g1-m4,g1-m5,g1-m6)",
    "group:room-old(g2-m1,g2-m2,g2-m3)",
    "session:solo-1",
    "session:solo-2",
    "session:solo-3",
  ]);
  expect(initial.hiddenCount).toBe(1);
  expect(initial.ordinaryCount).toBe(6);

  const expanded = recentSidebarWindow(sessions, rooms, GROUP_INITIAL_ROWS + 10);
  expect(expanded.entries.length).toBe(6);
  expect(expanded.hiddenCount).toBe(0);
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
  expect(collapsed.entries.length).toBe(5);
  expect(collapsed.hiddenCount).toBe(1);

  const selectedMember = recentSidebarWindow(sessions, rooms, GROUP_INITIAL_ROWS, "old-m2");
  expect(selectedMember.entries.length).toBe(6);
  expect(selectedMember.hiddenCount).toBe(0);
  const revealedGroup = selectedMember.entries[5];
  expect(revealedGroup?.kind).toBe("group");
  if (revealedGroup?.kind === "group") {
    expect(revealedGroup.members.map((m) => m.id)).toEqual(["old-m1", "old-m2"]);
  }

  const runningSessions = sessions.map((s) => (s.id === "old-m1" ? { ...s, running: true } : s));
  const activeGroup = recentSidebarWindow(runningSessions, rooms, GROUP_INITIAL_ROWS);
  expect(activeGroup.entries.length).toBe(6);
  expect(activeGroup.hiddenCount).toBe(0);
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
  expect(
    result.entries.map((entry): string =>
      entry.kind === "session" ? entry.node.id : (entry.room as { roomId: string }).roomId,
    ),
  ).toEqual(["m1", "m2", "m3", "s1", "s2"]);
  expect(result.hiddenCount).toBe(1);
});

it("orders a group by its latest member activity and preserves groups with no loaded members", () => {
  const sessions = [recentRow("solo-1", 1000), recentRow("g1-m1", 1100)];
  const rooms = [
    { roomId: "room-bumped", updatedAt: 900, memberThreadIds: ["g1-m1"] },
    { roomId: "room-empty", updatedAt: 950, memberThreadIds: ["unloaded-m1"] },
  ];
  const result = recentSidebarWindow(sessions, rooms, GROUP_INITIAL_ROWS);
  expect(
    result.entries.map((entry) =>
      entry.kind === "group"
        ? `g:${entry.room.roomId}:${entry.members.length}`
        : `s:${entry.node.id}`,
    ),
  ).toEqual(["g:room-bumped:1", "s:solo-1", "g:room-empty:0"]);
});

it("hides hiddenMemberThreadIds from Recent member rows while keeping activity, recency, and pinned fallback", () => {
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
  const allSessions = [...sessions, recentRow("hidden-only", 996)];

  const result = recentSidebarWindow(allSessions, rooms, GROUP_INITIAL_ROWS);
  expect(result.entries[0]?.kind).toBe("group");
  if (result.entries[0]?.kind === "group") {
    expect(result.entries[0].room.roomId).toBe("room-mix");
    expect(result.entries[0].updatedAt).toBe(1200);
    expect(result.entries[0].members.map((m) => m.id)).toEqual(["g-hidden-pinned", "g-visible"]);
  }
  const allHiddenEntry = groupEntry<
    { members: unknown[]; updatedAt: number; room: { roomId: string } } & Record<string, any>
  >(
    result.entries.find(
      (entry) => entry.kind === "group" && entry.room.roomId === "room-all-hidden",
    ),
  );
  expect(allHiddenEntry.members).toEqual([]);
  expect(allHiddenEntry.updatedAt).toBe(996);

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
  expect(targeted.entries.length).toBe(6);
  const deepEntry = groupEntry<
    { members: unknown[]; updatedAt: number; room: { roomId: string } } & Record<string, any>
  >(targeted.entries[5]);
  expect(deepEntry.members).toEqual([]);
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
  expect([...hidden]).toEqual(["t-hidden"]);

  const filtered = filterVisibleSidebarSessions(
    [
      recentRow("t-hidden", 100),
      recentRow("t-hidden-pinned", 100, { pinned: true }),
      recentRow("t-shared", 100),
    ],
    new Set(["t-hidden", "t-hidden-pinned"]),
  );
  expect(filtered.map((row) => row.id)).toEqual(["t-hidden-pinned", "t-shared"]);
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
  expect(
    result.entries.map((entry) =>
      entry.kind === "group"
        ? `g:${entry.room.roomId}:${entry.updatedAt}:[${entry.members.map((m) => m.id).join(",")}]`
        : `s:${entry.node.id}:${entry.updatedAt}:[${entry.node.tree?.descendantIds.join(",") ?? ""}]`,
    ),
  ).toEqual([
    "g:room-nested:1300:[]",
    "s:solo-child-of-hidden-root:850:[]",
    "s:solo-parent:700:[solo-grandchild]",
  ]);
  const parentEntry = sessionEntry<{ node: { id: string; tree?: any } } & Record<string, any>>(
    result.entries.find((entry) => entry.kind === "session" && entry.node.id === "solo-parent"),
  );
  expect(parentEntry.node.tree?.children?.map((c: { id: string }) => c.id)).toEqual([
    "solo-grandchild",
  ]);
  expect(parentEntry.node.tree?.children?.[0]?.tree?.depth).toBe(1);
  expect(parentEntry.node.tree?.children?.[0]?.tree?.parentId).toBe("solo-parent");
  expect(parentEntry.node.tree?.activity.running).toBe(0);

  const promotedEntry = sessionEntry<{ node: { id: string; tree?: any } } & Record<string, any>>(
    result.entries.find(
      (entry) => entry.kind === "session" && entry.node.id === "solo-child-of-hidden-root",
    ),
  );
  expect(promotedEntry.node.tree?.depth).toBe(0);
  expect(promotedEntry.node.tree?.parentId).toBe(null);
});

it("hides hiddenMemberIds from Recents even when rooms is empty (project-assigned rooms or hidden Groups section)", () => {
  const sessions = [
    recentRow("hidden-member", 1000),
    recentRow("pinned-hidden-member", 950, { pinned: true }),
    recentRow("solo-1", 900),
  ];
  const result = recentSidebarWindow(sessions, [], GROUP_INITIAL_ROWS, undefined, undefined, {
    hiddenMemberIds: new Set(["hidden-member", "pinned-hidden-member"]),
  });
  expect(
    result.entries.map((entry): string =>
      entry.kind === "session" ? entry.node.id : (entry.room as { roomId: string }).roomId,
    ),
  ).toEqual(["pinned-hidden-member", "solo-1"]);
});

it("hides members through the explicit option without turning extra rooms into Recents rows", () => {
  // Regression for two coupled behaviours in the Recents window:
  // 1. Hidden members must disappear even though `rooms` only lists rooms to render.
  // 2. `rooms` also decides which group rows appear, so passing the full list (as a caller
  //    might be tempted to do just for filtering) would duplicate project-assigned rooms.
  const sessions = [recentRow("hidden-member", 1000), recentRow("solo-1", 900)];
  const rendered = [
    { roomId: "ungrouped-room", updatedAt: 800, memberThreadIds: [] as readonly string[] },
  ];
  const allRooms = [
    ...rendered,
    {
      roomId: "project-room",
      updatedAt: 700,
      memberThreadIds: ["hidden-member"] as readonly string[],
      hiddenMemberThreadIds: ["hidden-member"] as readonly string[],
    },
  ];
  const entryIds = (
    entries: readonly { kind: string; node?: { id: string }; room?: { roomId: string } }[],
  ) =>
    entries.flatMap((entry) =>
      entry.kind === "session" && entry.node
        ? [entry.node.id]
        : entry.room
          ? [`room:${entry.room.roomId}`]
          : [],
    );

  // The explicit hidden set filters the member while `rooms` keeps only the row to render.
  const result = recentSidebarWindow(sessions, rendered, GROUP_INITIAL_ROWS, undefined, undefined, {
    hiddenMemberIds: collectHiddenGroupMemberIds(allRooms),
  });
  expect(entryIds(result.entries)).toEqual(["solo-1", "room:ungrouped-room"]);

  // Passing the full room list instead would add the project room to Recents as a duplicate.
  const leaky = recentSidebarWindow(sessions, allRooms, GROUP_INITIAL_ROWS, undefined, undefined, {
    hiddenMemberIds: collectHiddenGroupMemberIds(allRooms),
  });
  expect(
    entryIds(leaky.entries).includes("room:project-room"),
    "rendering every room is what duplicates project rows, so callers must pass only Recents rooms",
  ).toBe(true);
});

it("keeps project-assigned rooms out of Recents while still hiding their members", () => {
  // The caller must never hand the full room list to recentSidebarWindow just to filter members:
  // every room passed there becomes a Recents row, which would duplicate project-assigned rooms.
  const unassigned = [
    {
      roomId: "ungrouped-room",
      title: "Ungrouped",
      pinned: false,
      updatedAt: 800,
      memberThreadIds: [] as SessionId[],
    },
  ];
  expect(
    recentGroupRoomRows(unassigned, { showGroupsSection: false, archivedOnly: false }),
  ).toEqual(unassigned);
  // With the Group Chats section visible, Recents renders no group rows at all.
  expect(recentGroupRoomRows(unassigned, { showGroupsSection: true, archivedOnly: false })).toEqual(
    [],
  );
  // The archived-only view never renders Recents group rows either.
  expect(recentGroupRoomRows(unassigned, { showGroupsSection: false, archivedOnly: true })).toEqual(
    [],
  );
});
