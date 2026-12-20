import { describe, expect, it } from "vitest";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { WorkspaceId, WorkspaceView } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { SessionStatus } from "@deepseek-ai/dsh-client-ui-session/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import type { SidebarGroupRoomItem } from "../src/client/contract/slots.ts";
import {
  activityNextRequestKindLocaleKey,
  collectReachablePendingUnderParent,
  compareActivityNextRequests,
  isPendingSessionReachable,
  selectOldestPendingUnderParent,
  shouldActivateNextRequest,
  type ActivityNextRequest,
} from "../src/client/activity-next-request.ts";
import {
  activityPriorityOf,
  collectUnreadSessionIds,
  deriveActivityView,
} from "../src/client/activity-view.ts";
import { resolveGroupMemberNodes } from "../src/client/rows/group-member-tree.ts";
import { indexThreadForest, visibleThreadRowKeys } from "../src/client/thread-tree.ts";
import {
  filterSessionsByHostScope,
  type HostScopeFilterState,
} from "../src/client/rows/host-scope-filter.ts";
import {
  deriveThreadForest,
  type SessionNode,
  type SessionRowState,
  type SessionStatuses,
} from "../src/client/tree.ts";

function makeSession(
  key: string,
  options: {
    updatedAt?: number;
    running?: boolean;
    blank?: boolean;
    origin?: SessionSummary["origin"];
    parent?: string | null;
    remote?: { hostId: string; displayName: string; state: string; color?: string };
  } = {},
): SessionSummary {
  return {
    id: SessionId(key),
    title: key,
    displayTitle: key,
    running: options.running ?? false,
    blank: options.blank ?? false,
    ...(options.origin === undefined ? {} : { origin: options.origin }),
    retainedBy: {},
    updatedAt: options.updatedAt ?? 100,
    projectionValues: {
      threadTreeParent: options.parent ?? null,
      threadReference: { hostId: options.remote?.hostId ?? "local" },
      ...(options.remote === undefined ? {} : { remoteHost: options.remote }),
    },
  };
}

function makeList(
  rows: readonly SessionSummary[],
  subagents: Readonly<Record<string, readonly { id: SessionId; running?: boolean }[]>> = {},
): SessionListState {
  const byId: Record<string, SessionSummary> = Object.fromEntries(rows.map((row) => [row.id, row]));
  for (const children of Object.values(subagents)) {
    for (const child of children) {
      if (byId[child.id] === undefined) {
        byId[child.id] = makeSession(child.id, {
          running: child.running ?? false,
          origin: "subagent",
        });
      }
    }
  }
  const projectionsBySession = Object.fromEntries(
    Object.entries(subagents).map(([parentId, children]) => [
      parentId,
      {
        values: {
          subagentCatalog: children.map((child) => ({
            id: child.id,
            title: child.id,
          })),
        },
      },
    ]),
  ) as SessionListState["projectionsBySession"];

  return {
    ids: rows.map((row) => row.id),
    byId,
    phase: "ready",
    projectionsBySession,
  };
}

function makeStatuses(
  entries: Readonly<
    Record<
      string,
      {
        running?: boolean;
        completionUnread?: boolean;
        pendingKind?: "approval" | "plan-review" | "question";
        review?: readonly unknown[];
        key?: string;
        pendingSince?: number;
      }
    >
  >,
): SessionStatuses {
  const map = new Map<SessionId, SessionStatus>();
  for (const [key, entry] of Object.entries(entries)) {
    const id = SessionId(key);
    map.set(id, {
      running: entry.running ?? false,
      completionUnread: entry.completionUnread ?? false,
      ...(entry.pendingSince === undefined ? {} : { pendingSince: entry.pendingSince }),
      pendingInteraction:
        entry.pendingKind === undefined
          ? undefined
          : ({
              kind: entry.pendingKind,
              review: entry.review,
              key: entry.key ?? `key:${key}`,
              sessionId: id,
            } as SessionStatus["pendingInteraction"]),
    } as SessionStatus);
  }
  return map;
}

function makeRoom(
  roomId: string,
  options: {
    updatedAt?: number;
    memberThreadIds?: readonly string[];
    hiddenMemberThreadIds?: readonly string[];
    title?: string;
    pinned?: boolean;
    hasUnreadMessages?: boolean;
    formerThreadIds?: Readonly<Record<string, readonly string[]>>;
  } = {},
): SidebarGroupRoomItem {
  const memberThreadIds = options.memberThreadIds ?? [];
  return {
    roomId,
    title: options.title ?? roomId,
    pinned: options.pinned ?? false,
    updatedAt: options.updatedAt ?? 100,
    memberThreadIds: memberThreadIds.map((id) => SessionId(id)),
    hiddenMemberThreadIds: (options.hiddenMemberThreadIds ?? []).map((id) => SessionId(id)),
    members: memberThreadIds.map((id, index) => {
      const formerThreadIds = (options.formerThreadIds?.[id] ?? []).map((threadId) =>
        SessionId(threadId),
      );
      return {
        memberId: `${roomId}-member-${String(index)}`,
        threadId: SessionId(id),
        ...(formerThreadIds.length > 0 ? { formerThreadIds } : {}),
        displayName: id,
        openable: true,
      };
    }),
    ...(options.hasUnreadMessages === undefined
      ? {}
      : { hasUnreadMessages: options.hasUnreadMessages }),
  };
}

function entryLabel(
  entry:
    | {
        readonly kind: "session";
        readonly node: { readonly id: SessionId };
      }
    | {
        readonly kind: "group";
        readonly room: { readonly roomId: string };
      },
): string {
  return entry.kind === "session" ? `session:${entry.node.id}` : `group:${entry.room.roomId}`;
}

const defaultRowState: SessionRowState = {
  pinnedSessionIds: [],
  archivedSessionIds: [],
  archivedFilter: "default",
};

describe("deriveActivityView", () => {
  it("omits hidden requests even for pinned group seats", () => {
    const list = makeList([
      makeSession("room"),
      makeSession("hidden", { parent: "room" }),
      makeSession("visible", { parent: "room" }),
    ]);
    const statuses = makeStatuses({
      hidden: { pendingKind: "approval", pendingSince: 1 },
      visible: { pendingKind: "question", pendingSince: 2 },
    });
    const view = deriveActivityView(
      list,
      { ...defaultRowState, pinnedSessionIds: [SessionId("hidden")] },
      statuses,
      [makeRoom("group", { memberThreadIds: ["hidden"], hiddenMemberThreadIds: ["hidden"] })],
    );
    // The group retains its pending indicator, but only the visible request is reachable
    // from a standalone row, even when the hidden member has an older request.
    expect(view.pendingCount).toBe(2);
    expect(view.entries.filter((entry) => entry.kind === "group")).toHaveLength(1);
    expect(view.rows.map((row) => row.id)).toEqual([SessionId("room")]);
    expect(view.rows).toHaveLength(1);
    expect(selectOldestPendingUnderParent(view.rows[0]!, statuses)?.sessionId).toBe("visible");
  });
  it("filters to pending, running (including subagents), and unread sessions while excluding idle, blank, subagent, and archived rows", () => {
    const list = makeList(
      [
        makeSession("idle", { updatedAt: 500 }),
        makeSession("blank-draft", { blank: true, updatedAt: 600 }),
        makeSession("subagent-row", { origin: "subagent", running: true, updatedAt: 700 }),
        makeSession("archived-unread", { updatedAt: 800 }),
        makeSession("archived-running", { running: true, updatedAt: 900 }),
        makeSession("approval-row", { updatedAt: 100 }),
        makeSession("plan-row", { updatedAt: 200 }),
        makeSession("question-row", { updatedAt: 150 }),
        makeSession("running-row", { running: true, updatedAt: 250 }),
        makeSession("subagent-host", { updatedAt: 300 }),
        makeSession("unread-old", { updatedAt: 120 }),
        makeSession("unread-new", { updatedAt: 400 }),
      ],
      {
        "subagent-host": [{ id: SessionId("child-agent"), running: true }],
      },
    );
    const statuses = makeStatuses({
      "archived-unread": { completionUnread: true },
      "archived-running": { running: true },
      "approval-row": { pendingKind: "approval" },
      "plan-row": { pendingKind: "plan-review" },
      "question-row": { pendingKind: "question" },
      "running-row": { running: true },
      "unread-old": { completionUnread: true },
      "unread-new": { completionUnread: true },
    });

    // Even when the main sidebar shows archived rows or archived-only, Activity View excludes archived sessions.
    for (const archivedFilter of ["default", "show", "only"] as const) {
      const projection = deriveActivityView(
        list,
        {
          ...defaultRowState,
          archivedSessionIds: [SessionId("archived-unread"), SessionId("archived-running")],
          archivedFilter,
        },
        statuses,
      );

      expect(projection.rows.map((row) => row.id)).toEqual([
        SessionId("plan-row"),
        SessionId("question-row"),
        SessionId("approval-row"),
        SessionId("subagent-host"),
        SessionId("running-row"),
        SessionId("unread-new"),
        SessionId("unread-old"),
      ]);
      expect(projection.unreadSessionIds).toEqual([
        SessionId("unread-new"),
        SessionId("unread-old"),
      ]);
      expect(projection.pendingCount).toBe(3);
      expect(projection.runningCount).toBe(2);
      expect(projection.unreadCount).toBe(2);
      expect(projection.hasAttention).toBe(true);
    }
  });

  it("keeps stable ordering for ties within the same priority bucket", () => {
    const list = makeList([
      makeSession("unread-first", { updatedAt: 500 }),
      makeSession("unread-second", { updatedAt: 500 }),
      makeSession("unread-third", { updatedAt: 500 }),
    ]);
    const statuses = makeStatuses({
      "unread-first": { completionUnread: true },
      "unread-second": { completionUnread: true },
      "unread-third": { completionUnread: true },
    });

    const projection = deriveActivityView(list, defaultRowState, statuses);
    expect(projection.rows.map((row) => row.id)).toEqual([
      SessionId("unread-first"),
      SessionId("unread-second"),
      SessionId("unread-third"),
    ]);
  });

  it("surfaces idle parents with active descendants and collects all unread IDs across the subtree", () => {
    const list = makeList([
      makeSession("parent-with-unread-grandchild", { updatedAt: 100 }),
      makeSession("mid-idle", { parent: "parent-with-unread-grandchild", updatedAt: 150 }),
      makeSession("grandchild-unread", { parent: "mid-idle", updatedAt: 600 }),
      makeSession("parent-with-pending-child", { updatedAt: 200 }),
      makeSession("child-pending", { parent: "parent-with-pending-child", updatedAt: 210 }),
      makeSession("child-unread", { parent: "parent-with-pending-child", updatedAt: 220 }),
      makeSession("standalone-running", { running: true, updatedAt: 500 }),
      makeSession("standalone-unread", { updatedAt: 300 }),
    ]);

    const statusEntries = {
      "grandchild-unread": { completionUnread: true },
      "child-pending": { pendingKind: "approval" as const },
      "child-unread": { completionUnread: true },
      "standalone-running": { running: true },
      "standalone-unread": { completionUnread: true },
    };
    const statuses = makeStatuses(statusEntries);

    const projection = deriveActivityView(list, defaultRowState, statuses);

    // Pending subtree ranks first, running second, unread subtree (effective updatedAt 600) ahead of unread (300).
    expect(projection.rows.map((row) => row.id)).toEqual([
      SessionId("parent-with-pending-child"),
      SessionId("standalone-running"),
      SessionId("parent-with-unread-grandchild"),
      SessionId("standalone-unread"),
    ]);
    expect(activityPriorityOf(projection.rows[0]!)).toBe(0);
    expect(activityPriorityOf(projection.rows[1]!)).toBe(1);
    expect(activityPriorityOf(projection.rows[2]!)).toBe(2);

    const unreadIds = collectUnreadSessionIds(projection.rows);
    expect(unreadIds).toEqual([
      SessionId("child-unread"),
      SessionId("grandchild-unread"),
      SessionId("standalone-unread"),
    ]);
    expect(projection.unreadSessionIds).toEqual(unreadIds);

    // Simulating markCompletionsRead(unreadIds) clears only unread reminders, leaving pending & running untouched.
    const afterMarkRead = new Map(statuses);
    for (const id of unreadIds) {
      const current = afterMarkRead.get(id);
      if (current) afterMarkRead.set(id, { ...current, completionUnread: false });
    }
    const nextProjection = deriveActivityView(list, defaultRowState, afterMarkRead);
    expect(nextProjection.rows.map((row) => row.id)).toEqual([
      SessionId("parent-with-pending-child"),
      SessionId("standalone-running"),
    ]);
    expect(nextProjection.unreadSessionIds).toEqual([]);
    expect(nextProjection.pendingCount).toBe(1);
    expect(nextProjection.runningCount).toBe(1);
    expect(nextProjection.hasAttention).toBe(true);
  });

  it("sets hasAttention to false when sessions are only running without pending interactions or unread completions", () => {
    const list = makeList([makeSession("worker", { running: true, updatedAt: 100 })]);
    const statuses = makeStatuses({ worker: { running: true } });

    const projection = deriveActivityView(list, defaultRowState, statuses);
    expect(projection.rows.map((row) => row.id)).toEqual([SessionId("worker")]);
    expect(projection.runningCount).toBe(1);
    expect(projection.pendingCount).toBe(0);
    expect(projection.unreadCount).toBe(0);
    expect(projection.hasAttention).toBe(false);
  });

  it("scopes activity rows and unread collection to the active host scope filter", () => {
    const remote = {
      hostId: "remote-peer:demo-node",
      displayName: "Demo Node",
      state: "connected",
      color: "blue",
    };
    const workspaces: WorkspaceView[] = [
      {
        workspaceId: "ws-local" as WorkspaceId,
        title: "alpha-app",
        path: "/work/alpha-app",
        sessionIds: [SessionId("local-unread")],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        workspaceId: "ws-remote" as WorkspaceId,
        title: "beta-service",
        path: "/srv/beta-service",
        sessionIds: [SessionId("remote-unread")],
        remote,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ];
    const fullList = makeList([
      makeSession("local-unread", { updatedAt: 200 }),
      makeSession("remote-unread", { updatedAt: 300, remote }),
    ]);
    const statuses = makeStatuses({
      "local-unread": { completionUnread: true },
      "remote-unread": { completionUnread: true },
    });

    const remoteOnlyFilter: HostScopeFilterState = {
      selectedHost: remote.hostId,
      perHost: {},
    };
    const allowedIds = new Set(
      filterSessionsByHostScope(
        fullList.ids.map((id) => ({
          id,
          remote: fullList.byId[id]?.projectionValues?.remoteHost ?? undefined,
        })),
        new Set(["ws-remote"]),
        workspaces,
        remoteOnlyFilter,
      ).map((entry) => entry.id),
    );
    const scopedList: SessionListState = {
      ...fullList,
      ids: fullList.ids.filter((id) => allowedIds.has(id)),
    };

    const projection = deriveActivityView(scopedList, defaultRowState, statuses);
    expect(projection.rows.map((row) => row.id)).toEqual([SessionId("remote-unread")]);
    expect(projection.unreadSessionIds).toEqual([SessionId("remote-unread")]);
  });

  it("ignores malformed non-array subagentCatalog projections without throwing", () => {
    const parent = makeSession("parent-bad-catalog", { updatedAt: 400, running: true });
    const list: SessionListState = {
      ids: [parent.id],
      byId: { [parent.id]: parent },
      phase: "ready",
      projectionsBySession: {
        [parent.id]: {
          values: {
            subagentCatalog: { broken: true } as unknown as [],
          },
        },
      } as SessionListState["projectionsBySession"],
    };
    const projection = deriveActivityView(list, defaultRowState, new Map());
    expect(projection.rows.map((row) => row.id)).toEqual([parent.id]);
    expect(projection.rows[0]?.runningSubagentCount).toBe(0);
  });

  it("aggregates active group rooms with hidden members and sorts them with sessions by priority and recency", () => {
    const list = makeList([
      makeSession("solo-pending", { updatedAt: 50 }),
      makeSession("solo-running", { running: true, updatedAt: 200 }),
      makeSession("solo-unread", { updatedAt: 250 }),
      makeSession("g-pending", { updatedAt: 100 }),
      makeSession("g-running", { updatedAt: 300 }),
      makeSession("g-unread", { updatedAt: 400 }),
      makeSession("g-idle", { updatedAt: 999 }),
    ]);
    const statuses = makeStatuses({
      "solo-pending": { pendingKind: "approval" },
      "solo-running": { running: true },
      "solo-unread": { completionUnread: true },
      "g-pending": { pendingKind: "question" },
      "g-running": { running: true },
      "g-unread": { completionUnread: true },
    });
    const rooms = [
      makeRoom("room-pending", {
        updatedAt: 100,
        memberThreadIds: ["g-pending"],
        hiddenMemberThreadIds: ["g-pending"],
      }),
      makeRoom("room-running", {
        updatedAt: 300,
        memberThreadIds: ["g-running"],
        hiddenMemberThreadIds: ["g-running"],
      }),
      makeRoom("room-unread", {
        updatedAt: 400,
        memberThreadIds: ["g-unread"],
        hiddenMemberThreadIds: ["g-unread"],
      }),
      makeRoom("room-idle", {
        updatedAt: 999,
        memberThreadIds: ["g-idle"],
        hiddenMemberThreadIds: ["g-idle"],
      }),
    ];

    const projection = deriveActivityView(list, defaultRowState, statuses, rooms);

    expect(projection.entries.map(entryLabel)).toEqual([
      "group:room-pending",
      "session:solo-pending",
      "group:room-running",
      "session:solo-running",
      "group:room-unread",
      "session:solo-unread",
    ]);
    expect(projection.rows.map((row) => row.id)).toEqual([
      SessionId("solo-pending"),
      SessionId("solo-running"),
      SessionId("solo-unread"),
    ]);
    expect(projection.pendingCount).toBe(2);
    expect(projection.runningCount).toBe(2);
    expect(projection.unreadCount).toBe(2);
    expect(projection.unreadSessionIds).toEqual([SessionId("g-unread"), SessionId("solo-unread")]);
    expect(projection.hasAttention).toBe(true);
  });

  it("keeps non-hidden group members as standalone rows while deduplicating counts with the group row", () => {
    const list = makeList([makeSession("visible-member", { updatedAt: 100 })]);
    const statuses = makeStatuses({ "visible-member": { pendingKind: "approval" } });
    const rooms = [
      makeRoom("room-visible", { updatedAt: 100, memberThreadIds: ["visible-member"] }),
    ];

    const projection = deriveActivityView(list, defaultRowState, statuses, rooms);

    expect(projection.entries.map(entryLabel)).toEqual([
      "session:visible-member",
      "group:room-visible",
    ]);
    expect(projection.rows.map((row) => row.id)).toEqual([SessionId("visible-member")]);
    expect(projection.pendingCount).toBe(1);
    expect(projection.hasAttention).toBe(true);
  });

  it("promotes visible descendants of hidden members exactly once and resolves expanded group row keys", () => {
    const list = makeList([
      makeSession("hidden-parent", { updatedAt: 100 }),
      makeSession("visible-child", { parent: "hidden-parent", running: true, updatedAt: 500 }),
    ]);
    const statuses = makeStatuses({ "visible-child": { running: true } });
    const rooms = [
      makeRoom("room-tree", {
        updatedAt: 100,
        memberThreadIds: ["hidden-parent"],
        hiddenMemberThreadIds: ["hidden-parent"],
      }),
    ];

    const projection = deriveActivityView(list, defaultRowState, statuses, rooms);

    expect(projection.entries.map(entryLabel)).toEqual([
      "session:visible-child",
      "group:room-tree",
    ]);
    expect(projection.rows.map((row) => row.id)).toEqual([SessionId("visible-child")]);
    expect(projection.runningCount).toBe(1);
    const groupEntry = projection.entries.find((entry) => entry.kind === "group");
    expect(groupEntry?.kind).toBe("group");
    if (groupEntry?.kind !== "group") return;
    expect(groupEntry.memberNodes.map((node) => node.id)).toEqual([SessionId("hidden-parent")]);
    expect(groupEntry.memberNodes[0]?.tree?.parentId).toBe("activity-group:room-tree");
    expect(
      visibleThreadRowKeys(
        groupEntry.memberNodes,
        { "hidden-parent": true },
        (id) => `activity-group:room-tree:${id}`,
      ),
    ).toEqual(["activity-group:room-tree:hidden-parent", "activity-group:room-tree:visible-child"]);

    const rawForest = deriveThreadForest(list, defaultRowState, statuses);
    const resolved = resolveGroupMemberNodes(
      rooms[0],
      "activity-group:room-tree",
      indexThreadForest(rawForest),
      { list, statuses },
    );
    expect(resolved[0]?.tree?.children[0]?.id).toBe(SessionId("visible-child"));
  });

  it("collects unread group member ids without duplicates or archived/blank sessions and clears group-only activity on mark all read", () => {
    const list = makeList([
      makeSession("shared-unread", { updatedAt: 100 }),
      makeSession("room2-unread", { updatedAt: 110 }),
      makeSession("solo-unread", { updatedAt: 120 }),
      makeSession("archived-unread", { updatedAt: 130 }),
      makeSession("blank-draft", { blank: true, updatedAt: 140 }),
    ]);
    const statuses = makeStatuses({
      "shared-unread": { completionUnread: true },
      "room2-unread": { completionUnread: true },
      "solo-unread": { completionUnread: true },
      "archived-unread": { completionUnread: true },
      "blank-draft": { completionUnread: true },
    });
    const rowState: SessionRowState = {
      ...defaultRowState,
      archivedSessionIds: [SessionId("archived-unread")],
    };
    const rooms = [
      makeRoom("room-a", {
        updatedAt: 100,
        memberThreadIds: ["shared-unread", "archived-unread", "blank-draft"],
        hiddenMemberThreadIds: ["shared-unread", "archived-unread", "blank-draft"],
      }),
      makeRoom("room-b", {
        updatedAt: 110,
        memberThreadIds: ["shared-unread", "room2-unread"],
        hiddenMemberThreadIds: ["shared-unread", "room2-unread"],
      }),
    ];

    const projection = deriveActivityView(list, rowState, statuses, rooms);

    expect(projection.unreadSessionIds).toEqual([
      SessionId("solo-unread"),
      SessionId("shared-unread"),
      SessionId("room2-unread"),
    ]);
    expect(projection.unreadCount).toBe(3);
    expect(projection.unreadRoomIds).toEqual([]);
    expect(projection.hasAttention).toBe(true);

    const afterMarkRead = new Map(statuses);
    for (const id of projection.unreadSessionIds) {
      const current = afterMarkRead.get(id);
      if (current) afterMarkRead.set(id, { ...current, completionUnread: false });
    }
    const nextProjection = deriveActivityView(list, rowState, afterMarkRead, rooms);
    expect(nextProjection.entries).toEqual([]);
    expect(nextProjection.rows).toEqual([]);
    expect(nextProjection.unreadSessionIds).toEqual([]);
    expect(nextProjection.unreadCount).toBe(0);
    expect(nextProjection.unreadRoomIds).toEqual([]);
    expect(nextProjection.hasAttention).toBe(false);
  });

  it("keeps a group whose only activity is unread group messages and drops it once the group read cursor advances", () => {
    const list = makeList([makeSession("idle-member", { updatedAt: 10 })]);
    const statuses = makeStatuses({ "idle-member": {} });
    const unreadRoom = makeRoom("room-messages", {
      updatedAt: 300,
      memberThreadIds: ["idle-member"],
      hiddenMemberThreadIds: ["idle-member"],
      hasUnreadMessages: true,
    });

    const projection = deriveActivityView(list, defaultRowState, statuses, [unreadRoom]);

    expect(projection.rows).toEqual([]);
    expect(projection.entries.map(entryLabel)).toEqual(["group:room-messages"]);
    expect(projection.entries[0]?.priority).toBe(2);
    expect(projection.hasAttention).toBe(true);
    // Group message unread state is reported as room IDs; it never leaks into Session unread IDs.
    expect(projection.unreadRoomIds).toEqual(["room-messages"]);
    expect(projection.unreadSessionIds).toEqual([]);
    expect(projection.unreadCount).toBe(0);
    expect(projection.pendingCount).toBe(0);
    expect(projection.runningCount).toBe(0);

    // Marking the group read (cursor advanced upstream) removes the pure message-unread activity.
    const after = deriveActivityView(list, defaultRowState, statuses, [
      { ...unreadRoom, hasUnreadMessages: false },
    ]);
    expect(after.entries).toEqual([]);
    expect(after.unreadRoomIds).toEqual([]);
    expect(after.hasAttention).toBe(false);
  });

  it("ranks pending and running group members above unread group messages and retains them after messages are read", () => {
    const list = makeList([
      makeSession("mix-pending", { updatedAt: 50 }),
      makeSession("mix-running", { running: true, updatedAt: 60 }),
      makeSession("mix-idle", { updatedAt: 70 }),
      makeSession("run-only", { running: true, updatedAt: 80 }),
    ]);
    const statuses = makeStatuses({
      "mix-pending": { pendingKind: "approval" },
      "mix-running": { running: true },
    });
    const unreadRoom = (roomId: string, memberThreadIds: readonly string[]): SidebarGroupRoomItem =>
      makeRoom(roomId, {
        updatedAt: 900,
        memberThreadIds,
        hiddenMemberThreadIds: memberThreadIds,
        hasUnreadMessages: true,
      });
    const unreadRooms = [
      unreadRoom("room-mixed", ["mix-pending", "mix-running", "mix-idle"]),
      unreadRoom("room-running", ["run-only"]),
      unreadRoom("room-messages", []),
    ];

    const before = deriveActivityView(list, defaultRowState, statuses, unreadRooms);

    expect(before.entries.map(entryLabel)).toEqual([
      "group:room-mixed",
      "group:room-running",
      "group:room-messages",
    ]);
    expect(before.entries.map((entry) => entry.priority)).toEqual([0, 1, 2]);
    expect(before.unreadRoomIds).toEqual(["room-mixed", "room-running", "room-messages"]);
    expect(before.unreadSessionIds).toEqual([]);
    expect(before.unreadCount).toBe(0);
    expect(before.pendingCount).toBe(1);
    expect(before.runningCount).toBe(2);
    expect(before.hasAttention).toBe(true);

    // Marking the groups read only advances the message cursors; member Session activity is untouched.
    const readRooms = unreadRooms.map((room) => ({ ...room, hasUnreadMessages: false }));
    const after = deriveActivityView(list, defaultRowState, statuses, readRooms);
    expect(after.entries.map(entryLabel)).toEqual(["group:room-mixed", "group:room-running"]);
    expect(after.entries.map((entry) => entry.priority)).toEqual([0, 1]);
    expect(after.unreadRoomIds).toEqual([]);
    expect(after.pendingCount).toBe(1);
    expect(after.runningCount).toBe(2);
    expect(after.hasAttention).toBe(true);

    // A running-only group whose messages are read stays listed without asking for attention.
    const runningList = makeList([makeSession("run-only", { running: true, updatedAt: 80 })]);
    const runningStatuses = makeStatuses({ "run-only": { running: true } });
    const runningUnread = deriveActivityView(runningList, defaultRowState, runningStatuses, [
      unreadRooms[1]!,
    ]);
    expect(runningUnread.entries.map(entryLabel)).toEqual(["group:room-running"]);
    expect(runningUnread.unreadRoomIds).toEqual(["room-running"]);
    expect(runningUnread.hasAttention).toBe(true);
    const runningOnly = deriveActivityView(runningList, defaultRowState, runningStatuses, [
      readRooms[1]!,
    ]);
    expect(runningOnly.entries.map(entryLabel)).toEqual(["group:room-running"]);
    expect(runningOnly.unreadRoomIds).toEqual([]);
    expect(runningOnly.hasAttention).toBe(false);
  });

  it("counts a running delegated descendant for the group row even when it is not promoted as a standalone row", () => {
    const list = makeList([
      makeSession("delegator", { updatedAt: 100 }),
      makeSession("delegated-runner", { parent: "delegator", running: true, updatedAt: 500 }),
    ]);
    const statuses = makeStatuses({ "delegated-runner": { running: true } });
    const rooms = [
      makeRoom("room-delegated", {
        updatedAt: 100,
        memberThreadIds: ["delegator"],
        hiddenMemberThreadIds: ["delegator", "delegated-runner"],
      }),
    ];

    const projection = deriveActivityView(list, defaultRowState, statuses, rooms);

    // Both nodes are hidden, so no standalone row exists; the running count can only come from the group subtree.
    expect(projection.rows).toEqual([]);
    expect(projection.entries.map(entryLabel)).toEqual(["group:room-delegated"]);
    expect(projection.entries[0]?.priority).toBe(1);
    expect(projection.runningCount).toBe(1);
    expect(projection.pendingCount).toBe(0);
    expect(projection.unreadSessionIds).toEqual([]);
    expect(projection.hasAttention).toBe(false);
    const groupEntry = projection.entries[0];
    if (groupEntry?.kind !== "group") throw new Error("expected a group entry");
    expect(groupEntry.memberNodes.map((node) => node.id)).toEqual([SessionId("delegator")]);
    expect(groupEntry.memberNodes[0]?.tree?.children.map((child) => child.id)).toEqual([
      SessionId("delegated-runner"),
    ]);
  });

  it("keeps active descendants of an archived hidden member as standalone rows while shown members stay folded", () => {
    const list = makeList([
      makeSession("archived-hidden", { updatedAt: 100 }),
      makeSession("orphan-question", { parent: "archived-hidden", updatedAt: 600 }),
      makeSession("seated-hidden", { updatedAt: 200 }),
      makeSession("seated-runner", { parent: "seated-hidden", running: true, updatedAt: 500 }),
    ]);
    const statuses = makeStatuses({
      "orphan-question": { pendingKind: "question" },
      "seated-runner": { running: true },
    });
    const rowState: SessionRowState = {
      ...defaultRowState,
      archivedSessionIds: [SessionId("archived-hidden")],
    };
    // The hidden set follows delegation, so it still lists the archived member's descendants.
    const rooms = [
      makeRoom("room-mixed-hidden", {
        updatedAt: 100,
        memberThreadIds: ["archived-hidden", "seated-hidden"],
        hiddenMemberThreadIds: [
          "archived-hidden",
          "orphan-question",
          "seated-hidden",
          "seated-runner",
        ],
      }),
    ];

    const projection = deriveActivityView(list, rowState, statuses, rooms);

    // The archived member's fallback row has no children, so nothing shows `orphan-question`
    // inside the group: it must stay reachable as its own row.
    expect(projection.entries.map(entryLabel)).toEqual([
      "session:orphan-question",
      "group:room-mixed-hidden",
    ]);
    expect(projection.rows.map((row) => row.id)).toEqual([SessionId("orphan-question")]);
    expect(projection.pendingCount).toBe(1);
    expect(projection.runningCount).toBe(1);
    expect(projection.hasAttention).toBe(true);
    const groupEntry = projection.entries[1];
    if (groupEntry?.kind !== "group") throw new Error("expected a group entry");
    expect(groupEntry.priority).toBe(1);
    expect(groupEntry.memberNodes.map((node) => [node.id, node.archived])).toEqual([
      [SessionId("archived-hidden"), true],
      [SessionId("seated-hidden"), false],
    ]);
  });

  it("keeps a current member row when a seat's earlier thread subtree contains that member thread", () => {
    const list = makeList([
      makeSession("old-seat", { updatedAt: 100 }),
      makeSession("promoted", { parent: "old-seat", running: true, updatedAt: 500 }),
      makeSession("new-seat", { updatedAt: 120 }),
    ]);
    const statuses = makeStatuses({ promoted: { running: true } });
    const room = makeRoom("room-seat", {
      updatedAt: 100,
      memberThreadIds: ["promoted", "new-seat"],
      hiddenMemberThreadIds: ["new-seat"],
      formerThreadIds: { "new-seat": ["old-seat"] },
    });
    const rawForest = deriveThreadForest(list, defaultRowState, statuses);

    const resolved = resolveGroupMemberNodes(
      room,
      "activity-group:room-seat",
      indexThreadForest(rawForest),
      { list, statuses },
      { includeFormerThreads: true },
    );

    // The current binding wins: `promoted` keeps its own member row instead of being
    // swallowed as a descendant of the other seat's earlier thread.
    expect(resolved.map((node) => node.id)).toEqual([SessionId("promoted"), SessionId("new-seat")]);
    expect(resolved[1]?.tree?.children).toEqual([]);

    // Not attached to the seat, the earlier thread stays a standalone row holding the current
    // member; the Activity View folds only the hidden seat itself.
    const projection = deriveActivityView(list, defaultRowState, statuses, [room]);
    expect(projection.entries.map(entryLabel)).toEqual(["session:old-seat", "group:room-seat"]);
    expect(projection.runningCount).toBe(1);
  });

  it("keeps a visible member's delegated child that another seat lists as its earlier thread", () => {
    const list = makeList([
      makeSession("owner", { updatedAt: 100 }),
      makeSession("delegated", { parent: "owner", running: true, updatedAt: 500 }),
      makeSession("seat", { updatedAt: 120 }),
    ]);
    const statuses = makeStatuses({ delegated: { running: true } });
    const rooms = [
      makeRoom("room-owned", {
        updatedAt: 100,
        memberThreadIds: ["owner", "seat"],
        hiddenMemberThreadIds: ["seat"],
        formerThreadIds: { seat: ["delegated"] },
      }),
    ];

    const projection = deriveActivityView(list, defaultRowState, statuses, rooms);

    // `delegated` belongs to the visible member's own subtree, so it is not attached to the
    // hidden seat and stays inside the `owner` row.
    expect(projection.entries.map(entryLabel)).toEqual(["session:owner", "group:room-owned"]);
    expect(
      projection.rows.map((row) => [row.id, row.tree?.children.map((child) => child.id)]),
    ).toEqual([[SessionId("owner"), [SessionId("delegated")]]]);
  });

  it("folds a seat's earlier bound threads and their delegated descendants into the group row", () => {
    const list = makeList([
      makeSession("current", { updatedAt: 100 }),
      makeSession("old", { updatedAt: 120 }),
      makeSession("drawing", { parent: "old", running: true, updatedAt: 500 }),
    ]);
    const statuses = makeStatuses({ drawing: { running: true } });
    const rooms = [
      makeRoom("room-former", {
        updatedAt: 100,
        memberThreadIds: ["current"],
        hiddenMemberThreadIds: ["current"],
        formerThreadIds: { current: ["old"] },
      }),
    ];

    const projection = deriveActivityView(list, defaultRowState, statuses, rooms);

    // The seat is hidden, so its earlier thread folds into the group row instead of
    // staying a row of its own.
    expect(projection.entries.map(entryLabel)).toEqual(["group:room-former"]);
    expect(projection.entries.map((entry) => entry.priority)).toEqual([1]);
    expect(projection.rows).toEqual([]);
    expect(projection.runningCount).toBe(1);
    expect(projection.hasAttention).toBe(false);
    const groupEntry = projection.entries[0];
    if (groupEntry?.kind !== "group") throw new Error("expected a group entry");
    const memberNode = groupEntry.memberNodes[0];
    expect(groupEntry.memberNodes.map((node) => node.id)).toEqual([SessionId("current")]);
    expect(memberNode?.tree?.children.map((child) => child.id)).toEqual([SessionId("old")]);
    expect(memberNode?.tree?.children[0]?.tree?.children.map((child) => child.id)).toEqual([
      SessionId("drawing"),
    ]);
    expect(memberNode?.tree?.descendantIds).toEqual([SessionId("old"), SessionId("drawing")]);
    expect(memberNode?.tree?.activity.running).toBe(1);

    // The regular sidebar call leaves the earlier thread out of the group tree.
    const sidebarNodes = resolveGroupMemberNodes(
      rooms[0],
      "recent-group:room-former",
      indexThreadForest(deriveThreadForest(list, defaultRowState, statuses)),
      { list, statuses },
    );
    expect(
      sidebarNodes.map((node) => [node.id, node.tree?.children, node.tree?.descendantIds]),
    ).toEqual([[SessionId("current"), [], []]]);
  });

  it("keeps a visible seat's earlier thread as a standalone row", () => {
    const list = makeList([
      makeSession("current", { updatedAt: 100 }),
      makeSession("old", { updatedAt: 120 }),
      makeSession("drawing", { parent: "old", running: true, updatedAt: 500 }),
    ]);
    const statuses = makeStatuses({ drawing: { running: true } });
    const rooms = [
      makeRoom("room-visible-seat", {
        updatedAt: 100,
        memberThreadIds: ["current"],
        formerThreadIds: { current: ["old"] },
      }),
    ];

    const projection = deriveActivityView(list, defaultRowState, statuses, rooms);

    // A visible seat keeps its Threads as rows of their own; the group row still aggregates them.
    expect(projection.entries.map(entryLabel)).toEqual(["session:old", "group:room-visible-seat"]);
    expect(projection.rows.map((row) => row.id)).toEqual([SessionId("old")]);
    expect(projection.runningCount).toBe(1);
  });

  it("keeps an active descendant of an archived earlier thread as a standalone row", () => {
    const list = makeList([
      makeSession("current", { updatedAt: 100 }),
      makeSession("old", { updatedAt: 120 }),
      makeSession("drawing", { parent: "old", running: true, updatedAt: 500 }),
    ]);
    const statuses = makeStatuses({ drawing: { running: true } });
    const rowState: SessionRowState = {
      ...defaultRowState,
      archivedSessionIds: [SessionId("old")],
    };
    const rooms = [
      makeRoom("room-archived-former", {
        updatedAt: 100,
        memberThreadIds: ["current"],
        hiddenMemberThreadIds: ["current"],
        formerThreadIds: { current: ["old"] },
      }),
    ];

    const projection = deriveActivityView(list, rowState, statuses, rooms);

    // The archived earlier thread is not in the forest, so nothing attaches `drawing` to the
    // seat: it stays reachable as its own row.
    expect(projection.entries.map(entryLabel)).toEqual(["session:drawing"]);
    expect(projection.rows.map((row) => row.id)).toEqual([SessionId("drawing")]);
    expect(projection.runningCount).toBe(1);
  });

  it("attaches a nested member's earlier thread beneath that member inside the group tree", () => {
    const list = makeList([
      makeSession("lead", { updatedAt: 100 }),
      makeSession("nested", { parent: "lead", updatedAt: 110 }),
      makeSession("old-nested", { running: true, updatedAt: 500 }),
      makeSession("old-nested-child", { parent: "old-nested", updatedAt: 510 }),
    ]);
    const statuses = makeStatuses({ "old-nested": { running: true } });
    const room = makeRoom("room-nested", {
      updatedAt: 100,
      memberThreadIds: ["lead", "nested"],
      formerThreadIds: { nested: ["old-nested"] },
    });
    const forestById = indexThreadForest(deriveThreadForest(list, defaultRowState, statuses));
    const context = { list, statuses };

    const resolved = resolveGroupMemberNodes(
      room,
      "activity-group:room-nested",
      forestById,
      context,
      { includeFormerThreads: true },
    );

    // `nested` keeps a single row inside `lead`'s subtree; its earlier thread hangs beneath it.
    expect(resolved.map((node) => node.id)).toEqual([SessionId("lead")]);
    const nested = resolved[0]?.tree?.children[0];
    expect(nested?.id).toBe(SessionId("nested"));
    expect(nested?.tree?.children.map((child) => child.id)).toEqual([SessionId("old-nested")]);
    const earlier = nested?.tree?.children[0];
    expect(earlier?.tree).toMatchObject({ depth: 3, parentId: SessionId("nested") });
    expect(earlier?.tree?.children.map((child) => child.id)).toEqual([
      SessionId("old-nested-child"),
    ]);
    // Totals roll up from the earlier thread, through the nested member, to the top-level row.
    expect(nested?.tree?.descendantIds).toEqual([
      SessionId("old-nested"),
      SessionId("old-nested-child"),
    ]);
    expect(nested?.tree?.activity.running).toBe(1);
    expect(nested?.tree?.updatedAt).toBe(510);
    expect(resolved[0]?.tree?.descendantIds).toEqual([
      SessionId("nested"),
      SessionId("old-nested"),
      SessionId("old-nested-child"),
    ]);
    expect(resolved[0]?.tree?.activity.running).toBe(1);
    expect(resolved[0]?.tree?.updatedAt).toBe(510);

    // The regular sidebar call leaves the earlier thread out of the group tree.
    const sidebarNodes = resolveGroupMemberNodes(
      room,
      "recent-group:room-nested",
      forestById,
      context,
    );
    expect(sidebarNodes.map((node) => [node.id, node.tree?.descendantIds])).toEqual([
      [SessionId("lead"), [SessionId("nested")]],
    ]);
    expect(sidebarNodes[0]?.tree?.children[0]?.tree?.children).toEqual([]);
  });

  it.each([
    { seat: "visible", hiddenMemberThreadIds: [] as readonly string[], folded: false },
    { seat: "hidden", hiddenMemberThreadIds: ["nested"], folded: true },
  ])(
    "lists the group row for a nested member's running earlier thread with a $seat seat",
    ({ hiddenMemberThreadIds, folded }) => {
      const list = makeList([
        makeSession("lead", { updatedAt: 100 }),
        makeSession("nested", { parent: "lead", updatedAt: 110 }),
        makeSession("old-nested", { running: true, updatedAt: 500 }),
      ]);
      const statuses = makeStatuses({ "old-nested": { running: true } });
      const rooms = [
        makeRoom("room-nested", {
          updatedAt: 100,
          memberThreadIds: ["lead", "nested"],
          hiddenMemberThreadIds,
          formerThreadIds: { nested: ["old-nested"] },
        }),
      ];

      const projection = deriveActivityView(list, defaultRowState, statuses, rooms);

      // Only the earlier thread is active, so the group row depends on it being in the tree.
      const earlierRows = folded ? [] : ["session:old-nested"];
      expect(projection.entries.map(entryLabel)).toEqual([...earlierRows, "group:room-nested"]);
      expect(projection.rows.map((row) => row.id)).toEqual(folded ? [] : [SessionId("old-nested")]);
      expect(projection.entries.at(-1)?.priority).toBe(1);
      expect(projection.runningCount).toBe(1);
    },
  );

  it("keeps an earlier thread that another room shows as a visible member as a standalone row", () => {
    const list = makeList([
      makeSession("seat", { updatedAt: 100 }),
      makeSession("shared", { updatedAt: 120 }),
      makeSession("shared-runner", { parent: "shared", running: true, updatedAt: 500 }),
    ]);
    const statuses = makeStatuses({ "shared-runner": { running: true } });
    const rooms = [
      makeRoom("room-a", {
        updatedAt: 100,
        memberThreadIds: ["seat"],
        hiddenMemberThreadIds: ["seat"],
        formerThreadIds: { seat: ["shared"] },
      }),
      makeRoom("room-b", { updatedAt: 100, memberThreadIds: ["shared"] }),
    ];

    const projection = deriveActivityView(list, defaultRowState, statuses, rooms);

    // `shared` is a visible member in room-b, so room-a's hidden seat cannot fold it; both
    // group rows still aggregate its activity.
    expect(projection.entries.map(entryLabel)).toEqual([
      "session:shared",
      "group:room-a",
      "group:room-b",
    ]);
    expect(
      projection.rows.map((row) => [row.id, row.tree?.children.map((child) => child.id)]),
    ).toEqual([[SessionId("shared"), [SessionId("shared-runner")]]]);
    expect(projection.runningCount).toBe(1);
  });

  it("keeps a visible seat's earlier delegated thread as a standalone row", () => {
    const list = makeList([
      makeSession("hidden-seat", { updatedAt: 100 }),
      makeSession("shared-child", { parent: "hidden-seat", running: true, updatedAt: 500 }),
      makeSession("private-child", { parent: "hidden-seat", running: true, updatedAt: 400 }),
      makeSession("visible-seat", { updatedAt: 120 }),
    ]);
    const statuses = makeStatuses({
      "shared-child": { running: true },
      "private-child": { running: true },
    });
    const rooms = [
      makeRoom("room-shared-former", {
        updatedAt: 100,
        memberThreadIds: ["hidden-seat", "visible-seat"],
        hiddenMemberThreadIds: ["hidden-seat", "shared-child", "private-child"],
        formerThreadIds: { "visible-seat": ["shared-child"] },
      }),
    ];

    const projection = deriveActivityView(list, defaultRowState, statuses, rooms);

    // `shared-child` is hidden for its own seat but also an earlier thread of the visible
    // seat, so it stays a standalone row; its hidden sibling still folds into the group row.
    expect(projection.entries.map(entryLabel)).toEqual([
      "session:shared-child",
      "group:room-shared-former",
    ]);
    expect(projection.rows.map((row) => row.id)).toEqual([SessionId("shared-child")]);
    expect(projection.runningCount).toBe(2);
    const groupEntry = projection.entries[1];
    if (groupEntry?.kind !== "group") throw new Error("expected a group entry");
    expect(groupEntry.priority).toBe(1);
    expect(groupEntry.memberNodes[0]?.tree?.children.map((child) => child.id)).toEqual([
      SessionId("shared-child"),
      SessionId("private-child"),
    ]);
  });

  it("keeps a visible seat's earlier delegated descendants when a hidden seat encloses them", () => {
    const list = makeList([
      makeSession("hidden-seat", { updatedAt: 100 }),
      makeSession("earlier", { parent: "hidden-seat", updatedAt: 110 }),
      makeSession("earlier-runner", { parent: "earlier", running: true, updatedAt: 500 }),
      makeSession("visible-seat", { updatedAt: 120 }),
    ]);
    const statuses = makeStatuses({ "earlier-runner": { running: true } });
    const rooms = [
      makeRoom("room-earlier-delegated", {
        updatedAt: 100,
        memberThreadIds: ["hidden-seat", "visible-seat"],
        hiddenMemberThreadIds: ["hidden-seat", "earlier", "earlier-runner"],
        formerThreadIds: { "visible-seat": ["earlier"] },
      }),
    ];

    const projection = deriveActivityView(list, defaultRowState, statuses, rooms);

    // `earlier` is a visible seat, so its delegated runner stays in its own row and rolls
    // activity up to it instead of being folded into the group row alone.
    expect(projection.entries.map(entryLabel)).toEqual([
      "session:earlier",
      "group:room-earlier-delegated",
    ]);
    expect(projection.rows.map((row) => row.id)).toEqual([SessionId("earlier")]);
    expect(projection.entries[0]?.priority).toBe(1);
    expect(projection.rows[0]?.tree?.children.map((child) => child.id)).toEqual([
      SessionId("earlier-runner"),
    ]);
    expect(projection.runningCount).toBe(1);
    expect(projection.hasAttention).toBe(false);
    const groupEntry = projection.entries[1];
    if (groupEntry?.kind !== "group") throw new Error("expected a group entry");
    expect(groupEntry.priority).toBe(1);
    expect(groupEntry.memberNodes[0]?.tree?.descendantIds).toEqual([
      SessionId("earlier"),
      SessionId("earlier-runner"),
    ]);
  });

  it("still folds a hidden sibling of a visible seat's earlier delegated thread", () => {
    const list = makeList([
      makeSession("hidden-seat", { updatedAt: 100 }),
      makeSession("earlier", { parent: "hidden-seat", updatedAt: 110 }),
      makeSession("earlier-runner", { parent: "earlier", running: true, updatedAt: 500 }),
      makeSession("hidden-sibling", { parent: "hidden-seat", running: true, updatedAt: 400 }),
      makeSession("visible-seat", { updatedAt: 120 }),
    ]);
    const statuses = makeStatuses({
      "earlier-runner": { running: true },
      "hidden-sibling": { running: true },
    });
    const rooms = [
      makeRoom("room-earlier-delegated", {
        updatedAt: 100,
        memberThreadIds: ["hidden-seat", "visible-seat"],
        hiddenMemberThreadIds: ["hidden-seat", "earlier", "earlier-runner", "hidden-sibling"],
        formerThreadIds: { "visible-seat": ["earlier"] },
      }),
    ];

    const projection = deriveActivityView(list, defaultRowState, statuses, rooms);

    // Only the visible seat keeps its row; the hidden sibling still folds into the group.
    expect(projection.entries.map(entryLabel)).toEqual([
      "session:earlier",
      "group:room-earlier-delegated",
    ]);
    expect(projection.rows.map((row) => row.id)).toEqual([SessionId("earlier")]);
    expect(projection.runningCount).toBe(2);
    expect(projection.hasAttention).toBe(false);
  });

  it("mounts an earlier thread beneath its seat when an enclosing earlier thread cannot attach to a current member", () => {
    const list = makeList([
      makeSession("old-enclosing", { updatedAt: 100 }),
      makeSession("current-in-old", { parent: "old-enclosing", updatedAt: 110 }),
      makeSession("old-nested", { parent: "old-enclosing", updatedAt: 120 }),
      makeSession("old-nested-child", { parent: "old-nested", running: true, updatedAt: 500 }),
      makeSession("new-seat", { updatedAt: 130 }),
    ]);
    const statuses = makeStatuses({ "old-nested-child": { running: true } });
    const room = makeRoom("room-partial-former", {
      updatedAt: 100,
      memberThreadIds: ["current-in-old", "new-seat"],
      hiddenMemberThreadIds: ["new-seat"],
      formerThreadIds: { "new-seat": ["old-enclosing", "old-nested"] },
    });
    const forestById = indexThreadForest(deriveThreadForest(list, defaultRowState, statuses));
    const context = { list, statuses };

    const resolved = resolveGroupMemberNodes(
      room,
      "activity-group:room-partial-former",
      forestById,
      context,
      { includeFormerThreads: true },
    );

    // `old-enclosing` holds the current member `current-in-old`, so it cannot attach;
    // `old-nested` still mounts beneath `new-seat` with its running child.
    expect(resolved.map((node) => node.id)).toEqual([
      SessionId("current-in-old"),
      SessionId("new-seat"),
    ]);
    expect(resolved[0]?.tree?.children).toEqual([]);
    expect(resolved[1]?.tree?.children.map((child) => child.id)).toEqual([SessionId("old-nested")]);
    expect(resolved[1]?.tree?.children[0]?.tree?.children.map((child) => child.id)).toEqual([
      SessionId("old-nested-child"),
    ]);

    const projection = deriveActivityView(list, defaultRowState, statuses, [room]);
    expect(projection.entries.map(entryLabel)).toEqual(["group:room-partial-former"]);
    expect(projection.rows).toEqual([]);
    expect(projection.entries[0]?.priority).toBe(1);
    expect(projection.runningCount).toBe(1);
    const groupEntry = projection.entries[0];
    if (groupEntry?.kind !== "group") throw new Error("expected a group entry");
    expect(groupEntry.memberNodes[1]?.tree?.children.map((child) => child.id)).toEqual([
      SessionId("old-nested"),
    ]);
    expect(
      groupEntry.memberNodes[1]?.tree?.children[0]?.tree?.children.map((child) => child.id),
    ).toEqual([SessionId("old-nested-child")]);
  });

  it("still mounts an enclosing earlier thread once and nests its earlier descendant beneath it", () => {
    const list = makeList([
      makeSession("old-enclosing", { updatedAt: 100 }),
      makeSession("old-nested", { parent: "old-enclosing", updatedAt: 120 }),
      makeSession("old-nested-child", { parent: "old-nested", running: true, updatedAt: 500 }),
      makeSession("current", { updatedAt: 130 }),
    ]);
    const statuses = makeStatuses({ "old-nested-child": { running: true } });
    const room = makeRoom("room-outer-former", {
      updatedAt: 100,
      memberThreadIds: ["current"],
      hiddenMemberThreadIds: ["current"],
      formerThreadIds: { current: ["old-enclosing", "old-nested"] },
    });
    const forestById = indexThreadForest(deriveThreadForest(list, defaultRowState, statuses));
    const context = { list, statuses };

    const resolved = resolveGroupMemberNodes(
      room,
      "activity-group:room-outer-former",
      forestById,
      context,
      { includeFormerThreads: true },
    );

    expect(resolved.map((node) => node.id)).toEqual([SessionId("current")]);
    expect(resolved[0]?.tree?.children.map((child) => child.id)).toEqual([
      SessionId("old-enclosing"),
    ]);
    expect(resolved[0]?.tree?.children[0]?.tree?.children.map((child) => child.id)).toEqual([
      SessionId("old-nested"),
    ]);
    expect(
      resolved[0]?.tree?.children[0]?.tree?.children[0]?.tree?.children.map((child) => child.id),
    ).toEqual([SessionId("old-nested-child")]);

    const projection = deriveActivityView(list, defaultRowState, statuses, [room]);
    expect(projection.entries.map(entryLabel)).toEqual(["group:room-outer-former"]);
    expect(projection.rows).toEqual([]);
    expect(projection.entries[0]?.priority).toBe(1);
    expect(projection.runningCount).toBe(1);
    const groupEntry = projection.entries[0];
    if (groupEntry?.kind !== "group") throw new Error("expected a group entry");
    expect(groupEntry.memberNodes.map((node) => node.id)).toEqual([SessionId("current")]);
    expect(groupEntry.memberNodes[0]?.tree?.children.map((child) => child.id)).toEqual([
      SessionId("old-enclosing"),
    ]);
  });

  it("keeps group-only activity out of the empty state and reflects pending/unread groups in hasAttention", () => {
    const list = makeList([makeSession("idle-session", { updatedAt: 10 })]);
    const runningStatuses = makeStatuses({ "g-running": { running: true } });
    const runningRoom = makeRoom("room-running", {
      updatedAt: 10,
      memberThreadIds: ["g-running"],
      hiddenMemberThreadIds: ["g-running"],
    });
    // The hidden member itself is in the list but pruned from standalone rows.
    const withMember = makeList([
      makeSession("idle-session", { updatedAt: 10 }),
      makeSession("g-running", { updatedAt: 10 }),
    ]);

    const runningOnly = deriveActivityView(withMember, defaultRowState, runningStatuses, [
      runningRoom,
    ]);
    expect(runningOnly.rows).toEqual([]);
    expect(runningOnly.entries.map(entryLabel)).toEqual(["group:room-running"]);
    expect(runningOnly.runningCount).toBe(1);
    expect(runningOnly.pendingCount).toBe(0);
    expect(runningOnly.hasAttention).toBe(false);

    const pendingStatuses = makeStatuses({ "g-running": { pendingKind: "plan-review" } });
    const pendingOnly = deriveActivityView(withMember, defaultRowState, pendingStatuses, [
      runningRoom,
    ]);
    expect(pendingOnly.entries.map(entryLabel)).toEqual(["group:room-running"]);
    expect(pendingOnly.pendingCount).toBe(1);
    expect(pendingOnly.hasAttention).toBe(true);

    const unreadStatuses = makeStatuses({ "g-running": { completionUnread: true } });
    const unreadOnly = deriveActivityView(withMember, defaultRowState, unreadStatuses, [
      runningRoom,
    ]);
    expect(unreadOnly.entries.map(entryLabel)).toEqual(["group:room-running"]);
    expect(unreadOnly.unreadSessionIds).toEqual([SessionId("g-running")]);
    expect(unreadOnly.hasAttention).toBe(true);
    // Keep the idle-only list referenced to prove it does not contribute entries.
    expect(
      deriveActivityView(list, defaultRowState, pendingStatuses, [runningRoom]).entries,
    ).toEqual([]);
  });
});

describe("activity next request", () => {
  function parentNode(
    list: SessionListState,
    statuses: SessionStatuses,
    parentKey: string,
  ): SessionNode {
    const projection = deriveActivityView(list, defaultRowState, statuses);
    const node = projection.rows.find((row) => row.id === SessionId(parentKey));
    expect(node).toBeDefined();
    return node!;
  }

  it("selects the oldest pending child with updatedAt and sessionId tie-breakers", () => {
    const list = makeList([
      makeSession("parent", { updatedAt: 1000 }),
      makeSession("child-b", { parent: "parent", updatedAt: 300 }),
      makeSession("child-a", { parent: "parent", updatedAt: 200 }),
      makeSession("child-c", { parent: "parent", updatedAt: 200 }),
    ]);
    const statuses = makeStatuses({
      "child-b": { pendingKind: "question", key: "q-b" },
      "child-a": { pendingKind: "approval", key: "a-a" },
      "child-c": { pendingKind: "plan-review", key: "p-c" },
    });
    const oldest = selectOldestPendingUnderParent(parentNode(list, statuses, "parent"), statuses);
    expect(oldest).toMatchObject({
      sessionId: SessionId("child-a"),
      kind: "approval",
      interactionKey: "a-a",
      parentId: SessionId("parent"),
      sortAt: 200,
    });
    expect(activityNextRequestKindLocaleKey(oldest!.kind)).toBe("permission");
  });

  it("prefers an explicit pending timestamp over session updatedAt", () => {
    const list = makeList([
      makeSession("parent", { updatedAt: 1000 }),
      makeSession("history", { parent: "parent", updatedAt: 10 }),
      makeSession("newer-session", { parent: "parent", updatedAt: 900 }),
      makeSession("older-session", { parent: "parent", updatedAt: 100 }),
    ]);
    const statuses = makeStatuses({
      history: { pendingKind: "question", review: [], pendingSince: 10 },
      "newer-session": { pendingKind: "question", key: "q-new", pendingSince: 50 },
      "older-session": { pendingKind: "approval", key: "a-old", pendingSince: 80 },
    });
    expect(
      selectOldestPendingUnderParent(parentNode(list, statuses, "parent"), statuses),
    ).toMatchObject({
      sessionId: SessionId("newer-session"),
      interactionKey: "q-new",
      sortAt: 50,
    });
  });

  it("skips offline peers and non-openable seats while keeping connected hosts", () => {
    const base = {
      blank: false as const,
      running: false,
      runningSubagentCount: 0,
      completed: false,
      pinned: false,
      archived: false,
    };
    const offline: SessionNode = {
      ...base,
      id: SessionId("offline"),
      title: "Offline twin",
      pendingInteraction: "approval",
      updatedAt: 1,
      remote: { hostId: "remote-peer:dead", displayName: "Dead Node", state: "offline" },
    };
    expect(isPendingSessionReachable(offline)).toBe(false);
    expect(
      isPendingSessionReachable({
        ...offline,
        id: SessionId("hidden"),
        remote: undefined,
        groupMemberFallback: { displayName: "Hidden", openable: false },
      }),
    ).toBe(false);

    const alive: SessionNode = {
      ...base,
      id: SessionId("alive"),
      title: "Alive",
      pendingInteraction: "question",
      updatedAt: 50,
      remote: { hostId: "remote-peer:alive", displayName: "Alive", state: "connected" },
    };
    const dead: SessionNode = {
      ...base,
      id: SessionId("dead"),
      title: "Dead",
      pendingInteraction: "approval",
      updatedAt: 10,
      remote: { hostId: "remote-peer:dead", displayName: "Dead", state: "offline" },
    };
    const parent: SessionNode = {
      ...base,
      id: SessionId("parent"),
      title: "parent",
      updatedAt: 100,
      tree: {
        parentId: null,
        depth: 0,
        children: [alive, dead].map((node) => ({
          ...node,
          tree: {
            parentId: SessionId("parent"),
            depth: 1,
            children: [],
            descendantIds: [],
            descendantCount: 0,
            updatedAt: node.updatedAt,
            activity: { running: 0, pendingInteraction: 0, completed: 0 },
          },
        })),
        descendantIds: [alive.id, dead.id],
        descendantCount: 2,
        updatedAt: 100,
        activity: { running: 0, pendingInteraction: 2, completed: 0 },
      },
    };
    const statuses = makeStatuses({
      alive: { pendingKind: "question", key: "alive-q" },
      dead: { pendingKind: "approval", key: "dead-a" },
    });
    const reachable = collectReachablePendingUnderParent(parent, statuses);
    expect(reachable.map((item) => item.sessionId)).toEqual([SessionId("alive")]);
    expect(reachable[0]?.hostDisplayName).toBe("Alive");
    expect(selectOldestPendingUnderParent(parent, statuses)?.interactionKey).toBe("alive-q");
    expect(activityNextRequestKindLocaleKey("question")).toBe("question");
    expect(activityNextRequestKindLocaleKey("plan-review")).toBe("planReview");
  });

  it("keeps duplicate owner labels distinct by session id and blocks repeated activation", () => {
    const list = makeList([
      makeSession("parent", { updatedAt: 100 }),
      { ...makeSession("left", { parent: "parent", updatedAt: 40 }), title: "Reviewer" },
      { ...makeSession("right", { parent: "parent", updatedAt: 50 }), title: "Reviewer" },
    ]);
    const statuses = makeStatuses({
      left: { pendingKind: "approval", key: "left-a" },
      right: { pendingKind: "approval", key: "right-a" },
    });
    const all = collectReachablePendingUnderParent(parentNode(list, statuses, "parent"), statuses);
    expect(all).toHaveLength(2);
    const staleParent = parentNode(list, statuses, "parent");
    expect(
      selectOldestPendingUnderParent(staleParent, makeStatuses({ left: {}, right: {} })),
    ).toBeUndefined();
    expect(selectOldestPendingUnderParent(staleParent, new Map())).toBeUndefined();
    expect(
      shouldActivateNextRequest(
        {
          parentId: staleParent.id,
          sessionId: all[0]!.sessionId,
          interactionKey: all[1]!.interactionKey,
        },
        staleParent.id,
        all[1],
      ),
    ).toBe(true);
    expect(new Set(all.map((item) => item.ownerLabel))).toEqual(new Set(["Reviewer"]));
    expect(
      selectOldestPendingUnderParent(parentNode(list, statuses, "parent"), statuses)?.sessionId,
    ).toBe(SessionId("left"));

    const candidate: ActivityNextRequest = {
      sessionId: SessionId("child"),
      kind: "question",
      interactionKey: "q-1",
      ownerLabel: "child",
      parentId: SessionId("parent"),
      hostId: undefined,
      hostDisplayName: undefined,
      sortAt: 1,
    };
    expect(shouldActivateNextRequest(undefined, SessionId("parent"), candidate)).toBe(true);
    expect(
      shouldActivateNextRequest(
        { parentId: SessionId("parent"), sessionId: candidate.sessionId, interactionKey: "q-1" },
        SessionId("parent"),
        candidate,
      ),
    ).toBe(false);
    expect(
      shouldActivateNextRequest(
        { parentId: SessionId("parent"), sessionId: candidate.sessionId, interactionKey: "q-1" },
        SessionId("parent"),
        { ...candidate, interactionKey: "q-2" },
      ),
    ).toBe(true);
    expect(
      compareActivityNextRequests(candidate, { ...candidate, sessionId: SessionId("d") }),
    ).toBeLessThan(0);
  });
});
