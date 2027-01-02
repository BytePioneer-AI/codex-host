import { describe, expect, it } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { UiSession } from "@deepseek-ai/dsh-client-ui-session/src/client/index.ts";
import {
  isGroupDelegatedSession,
  watchDelegatedUnread,
} from "../src/client/groups/delegated-unread.ts";
import type { GroupRoom, ThreadRoleSnapshot } from "@codexhost/shared-contracts";
import type {
  ISessions,
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  SessionStatus,
  SessionStatusSnapshot,
} from "@deepseek-ai/dsh-client-ui-session/client";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import { deriveActivityView } from "@deepseek-ai/dsh-client-ui-workspace/src/client/activity-view.ts";
import {
  collectHiddenGroupThreadIds,
  deriveRoomActivity,
  deriveRoomDelegatedThreads,
  deriveSidebarGroupRooms,
  findRoomForThreadOrDescendant,
  resolveThreadGroupOrigin,
} from "../src/client/groups/derive.ts";
import {
  DEFAULT_HISTORY_SUBSESSIONS_LIMIT,
  selectVisibleSubsessions,
} from "../src/client/groups/GroupSubsessionsMenu.tsx";
import groupsEn from "../src/client/groups/locales/en.json";
import groupsZh from "../src/client/groups/locales/zh.json";
import { type GroupsLocaleKey } from "../src/client/groups/locales.ts";
import { GroupStore } from "../src/client/groups/store.ts";

function makeRoom(
  roomId: string,
  title: string,
  members: ReadonlyArray<{
    readonly memberId: string;
    readonly threadId: string;
    readonly hostId?: GroupRoom["members"][number]["hostId"];
    readonly formerThreadIds?: string[];
    readonly displayName?: string;
    readonly status?: "active" | "muted" | "removed";
    readonly showInSidebar?: boolean;
  }>,
  overrides: Partial<GroupRoom> = {},
): GroupRoom {
  return {
    roomId,
    title,
    defaultCwd: "/workspace/demo",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    rosterVersion: 1,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T10:05:00.000Z",
    lastSeq: 1,
    memoryVersion: 0,
    members: members.map((member) => ({
      memberId: member.memberId,
      threadId: member.threadId,
      ...(member.hostId !== undefined ? { hostId: member.hostId } : {}),
      ...(member.formerThreadIds !== undefined ? { formerThreadIds: member.formerThreadIds } : {}),
      handle: member.memberId,
      displayName: member.displayName ?? member.memberId,
      harnessId: "claude-code",
      status: member.status ?? "active",
      ...(member.showInSidebar !== undefined ? { showInSidebar: member.showInSidebar } : {}),
      joinedAtSeq: 0,
      lastDeliveredSeq: 1,
      lastRosterVersion: 1,
      lastMemoryVersion: 0,
      createdAt: "2026-06-01T10:00:00.000Z",
    })),
    ...overrides,
  };
}

function makeSummary(
  id: string,
  options: {
    readonly title?: string;
    readonly parent?: string | null;
    readonly running?: boolean;
    readonly failed?: boolean;
    readonly updatedAt?: number;
    readonly origin?: "subagent";
    readonly blank?: boolean;
    readonly hostId?: string;
    readonly harnessIdentity?: { readonly id: string; readonly name: string } | null;
    readonly roleSnapshot?: ThreadRoleSnapshot | null;
    readonly draftRoleSlug?: string | null;
  } = {},
): SessionSummary {
  return {
    id: SessionId(id),
    title: options.title ?? id,
    displayTitle: options.title ?? id,
    cwd: "/workspace/demo",
    running: options.running ?? false,
    blank: options.blank ?? false,
    updatedAt: options.updatedAt ?? 1_000,
    retainedBy: {},
    ...(options.origin !== undefined ? { origin: options.origin } : {}),
    projectionValues: {
      threadTreeParent: options.parent ?? null,
      threadReference: { hostId: options.hostId ?? "local" },
      ...(options.failed ? { threadFailed: true } : {}),
      ...(options.harnessIdentity !== undefined
        ? { harnessIdentity: options.harnessIdentity }
        : {}),
      ...(options.roleSnapshot !== undefined ? { roleSnapshot: options.roleSnapshot } : {}),
      ...(options.draftRoleSlug !== undefined ? { draftRoleSlug: options.draftRoleSlug } : {}),
    },
  } as unknown as SessionSummary;
}

function makeList(rows: readonly SessionSummary[]): SessionListState {
  const byId: Record<SessionId, SessionSummary> = {};
  for (const row of rows) byId[row.id] = row;
  return {
    ids: rows.map((row) => row.id),
    byId,
    phase: "ready",
    projectionsBySession: {},
  };
}

function makeStatuses(
  entries: ReadonlyArray<readonly [string, Partial<SessionStatus>]>,
): SessionStatusSnapshot {
  const map = new Map<SessionId, SessionStatus>();
  for (const [id, status] of entries) {
    map.set(SessionId(id), {
      running: status.running,
      pendingInteraction: status.pendingInteraction,
      completionUnread: status.completionUnread ?? false,
    });
  }
  return map;
}

describe("group delegated subsession derivation", () => {
  it.each(["rooms", "parents"])(
    "clears only automatic group descendants when %s arrive late",
    (late) => {
      const room = makeRoom("team", "Team", [
        { memberId: "one", threadId: "root", formerThreadIds: ["former"] },
        { memberId: "two", threadId: "removed", status: "removed" },
      ]);
      const rows = [
        makeSummary("root"),
        makeSummary("former", { parent: "root" }),
        makeSummary("child", { parent: "root" }),
        makeSummary("grandchild", { parent: "child" }),
        makeSummary("history", { parent: "former" }),
        makeSummary("manual", { parent: "root" }),
        makeSummary("pending", { parent: "root" }),
        makeSummary("running", { parent: "root", running: true }),
        makeSummary("archived", { parent: "root" }),
        makeSummary("native", { parent: "root", origin: "subagent" }),
        makeSummary("remote", { parent: "root", hostId: "peer" }),
        makeSummary("other", { parent: "standalone" }),
        makeSummary("orphan", { parent: "removed" }),
        makeSummary("loop", { parent: "loop" }),
      ];
      const rooms = createSnapshotStore({ rooms: late === "rooms" ? [] : [room] });
      const list = createSnapshotStore(
        makeList(
          late === "parents"
            ? rows.map((row) => makeSummary(row.id, { running: row.running }))
            : rows,
        ),
      );
      const workspaces = createSnapshotStore({ archivedSessionIds: [SessionId("archived")] });
      const ctx = new Context();
      let status!: (id: SessionId, running: boolean) => void;
      ctx.provide("remote", {
        $on: (event: string, listener: typeof status) => {
          if (event === "api-session/status") status = listener;
          return () => {};
        },
      } as Context["remote"]);
      const ui = new UiSession(ctx, {
        list,
        retainInfo: () => createSnapshotStore({ referenceCount: 0, retainedBy: {} }),
        binding: () => undefined,
      } as unknown as ISessions);
      const stop = watchDelegatedUnread(rooms, list, workspaces, ui);
      const unread = () =>
        rows
          .filter(({ id }) => ui.sessionStatus.getSnapshot().get(id)?.completionUnread)
          .map(({ id }) => id);
      for (const { id } of rows) {
        if (id === "running") continue;
        if (id === "manual") ui.markCompletionUnread(id);
        else {
          status(id, true);
          status(id, false);
        }
      }
      const publish = ui.registerPendingInteraction(() => 1);
      publish(
        { key: "pending", kind: "question", sessionId: SessionId("pending") },
        async () => {},
      );
      expect(unread()).toContain("grandchild");
      if (late === "rooms") rooms.set({ rooms: [room] });
      else list.set(makeList(rows));
      // The remote completion can precede the directory's running=false update.
      status(SessionId("running"), false);
      expect(unread()).toEqual([
        "root",
        "former",
        "manual",
        "pending",
        "running",
        "archived",
        "native",
        "remote",
        "other",
        "orphan",
        "loop",
      ]);
      workspaces.set({ archivedSessionIds: [] });
      expect(unread()).not.toContain("archived");
      for (const detached of [false, true]) {
        if (detached)
          list.set(makeList(rows.map((row) => (row.id === "child" ? makeSummary("child") : row))));
        status(SessionId("grandchild"), true);
        status(SessionId("grandchild"), false);
        expect(unread().includes(SessionId("grandchild"))).toBe(detached);
      }
      stop();
    },
  );

  it("resolves single-level and multi-level descendants, sorts active-first, and counts per member", () => {
    const room = makeRoom("room-1", "Core Team", [
      { memberId: "m-alice", threadId: "t-alice", displayName: "Alice", showInSidebar: false },
      { memberId: "m-bob", threadId: "t-bob", displayName: "Bob", showInSidebar: false },
      {
        memberId: "m-removed",
        threadId: "t-removed",
        displayName: "Removed",
        status: "removed",
        showInSidebar: false,
      },
    ]);

    const list = makeList([
      makeSummary("t-alice", { title: "Alice root", updatedAt: 100 }),
      makeSummary("t-bob", { title: "Bob root", updatedAt: 100 }),
      makeSummary("sub-alice-done", {
        title: "Audit API",
        parent: "t-alice",
        updatedAt: 500,
      }),
      makeSummary("sub-alice-running", {
        title: "Write tests",
        parent: "t-alice",
        running: true,
        updatedAt: 400,
      }),
      makeSummary("sub-alice-grandchild", {
        title: "Verify edge case",
        parent: "sub-alice-running",
        running: true,
        updatedAt: 600,
      }),
      makeSummary("sub-bob-needs", {
        title: "Approve migration",
        parent: "t-bob",
        updatedAt: 300,
      }),
      makeSummary("sub-bob-failed", {
        title: "Broken deploy",
        parent: "t-bob",
        failed: true,
        updatedAt: 700,
      }),
      makeSummary("sub-native", {
        title: "Internal tool subagent",
        parent: "t-alice",
        origin: "subagent",
        running: true,
        updatedAt: 900,
      }),
      makeSummary("sub-removed", {
        title: "From removed member",
        parent: "t-removed",
        running: true,
        updatedAt: 950,
      }),
      makeSummary("sub-remote", {
        title: "Remote collision",
        parent: "t-alice",
        running: true,
        hostId: "remote-peer:p1",
        updatedAt: 980,
      }),
    ]);

    const statuses = makeStatuses([
      [
        "sub-bob-needs",
        {
          running: false,
          pendingInteraction: {
            key: "req-1",
            kind: "approval",
            sessionId: SessionId("sub-bob-needs"),
          },
        },
      ],
    ]);

    const summary = deriveRoomDelegatedThreads(room, list, statuses);
    expect(summary.totalCount).toBe(5);
    expect(summary.needsYouCount).toBe(1);
    expect(summary.runningCount).toBe(2);
    expect(summary.activeCount).toBe(3);

    expect(
      summary.items.map((item) => ({
        id: item.threadId,
        memberId: item.memberId,
        status: item.status,
        depth: item.depth,
      })),
    ).toEqual([
      { id: SessionId("sub-bob-needs"), memberId: "m-bob", status: "needsYou", depth: 1 },
      { id: SessionId("sub-alice-grandchild"), memberId: "m-alice", status: "running", depth: 2 },
      { id: SessionId("sub-alice-running"), memberId: "m-alice", status: "running", depth: 1 },
      { id: SessionId("sub-bob-failed"), memberId: "m-bob", status: "failed", depth: 1 },
      { id: SessionId("sub-alice-done"), memberId: "m-alice", status: "completed", depth: 1 },
    ]);

    expect(summary.activeSubsessionsByMember).toEqual({
      "m-alice": { totalCount: 3, runningCount: 2, needsYouCount: 0, activeCount: 2 },
      "m-bob": { totalCount: 2, runningCount: 0, needsYouCount: 1, activeCount: 1 },
    });
  });

  it("handles parent cycles safely without looping", () => {
    const room = makeRoom("room-cycle", "Cycle Room", [
      { memberId: "m-1", threadId: "t-1", showInSidebar: false },
    ]);
    const list = makeList([
      makeSummary("t-1"),
      makeSummary("cyc-a", { parent: "cyc-b", running: true }),
      makeSummary("cyc-b", { parent: "cyc-a", running: true }),
      makeSummary("self-loop", { parent: "self-loop", running: true }),
      makeSummary("valid-child", { parent: "t-1", running: true }),
    ]);

    const delegated = deriveRoomDelegatedThreads(room, list, new Map());
    expect(delegated.items.map((item) => item.threadId)).toEqual([SessionId("valid-child")]);

    const hidden = collectHiddenGroupThreadIds([room], list);
    expect([...hidden].sort()).toEqual([SessionId("t-1"), SessionId("valid-child")]);

    expect(findRoomForThreadOrDescendant([room], SessionId("cyc-a"), list)).toBeUndefined();
    expect(findRoomForThreadOrDescendant([room], SessionId("self-loop"), list)).toBeUndefined();
    expect(findRoomForThreadOrDescendant([room], SessionId("valid-child"), list)?.roomId).toBe(
      "room-cycle",
    );
  });

  it("hides recursive descendants of hidden members and reveals them when showInSidebar is enabled", () => {
    const makeTestRoom = (aliceVisible: boolean) =>
      makeRoom("room-1", "Dev Group", [
        { memberId: "m-alice", threadId: "t-alice", showInSidebar: aliceVisible },
        { memberId: "m-bob", threadId: "t-bob", showInSidebar: false },
      ]);

    const list = makeList([
      makeSummary("t-alice"),
      makeSummary("t-bob"),
      makeSummary("a-child", { parent: "t-alice" }),
      makeSummary("a-grandchild", { parent: "a-child" }),
      makeSummary("b-child", { parent: "t-bob" }),
      makeSummary("standalone"),
    ]);

    // Both members hidden: all members and recursive descendants are hidden.
    const hiddenAll = collectHiddenGroupThreadIds([makeTestRoom(false)], list);
    expect([...hiddenAll].sort()).toEqual([
      SessionId("a-child"),
      SessionId("a-grandchild"),
      SessionId("b-child"),
      SessionId("t-alice"),
      SessionId("t-bob"),
    ]);

    const sidebarHidden = deriveSidebarGroupRooms([makeTestRoom(false)], list);
    expect(sidebarHidden[0]?.hiddenMemberThreadIds).toEqual([
      SessionId("a-child"),
      SessionId("a-grandchild"),
      SessionId("b-child"),
      SessionId("t-alice"),
      SessionId("t-bob"),
    ]);

    // Enabling showInSidebar for Alice reveals Alice and all of Alice's descendants while Bob stays hidden.
    const hiddenBobOnly = collectHiddenGroupThreadIds([makeTestRoom(true)], list);
    expect([...hiddenBobOnly].sort()).toEqual([SessionId("b-child"), SessionId("t-bob")]);

    // If a descendant is itself an explicitly visible member of another room, it and its children stay visible.
    const room2 = makeRoom("room-2", "Visible Sub", [
      { memberId: "m-sub", threadId: "a-child", showInSidebar: true },
    ]);
    const hiddenAcrossRooms = collectHiddenGroupThreadIds([makeTestRoom(false), room2], list);
    expect([...hiddenAcrossRooms].sort()).toEqual([
      SessionId("b-child"),
      SessionId("t-alice"),
      SessionId("t-bob"),
    ]);
  });

  it.each(["local", "remote-peer:direct"] as const)(
    "uses the %s route for sidebar visibility and activity folding",
    (hostId) => {
      const owner = "remote-peer:owner";
      const peer = "remote-peer:seat";
      const encode = (host: string, thread: string) =>
        `web-remote:${btoa(JSON.stringify([host, thread])).replace(/=+$/u, "")}`;
      const scoped = (thread: string) => encode(owner, `${peer}\0${thread}`);
      const target = (thread: string) => (hostId === "local" ? thread : encode(hostId, thread));
      const remote = { hostId, displayName: "Direct", state: "connected", online: true };
      const roomFor = (showInSidebar: boolean) => {
        const room = makeRoom(
          "r",
          "Team",
          [
            {
              memberId: "seat",
              hostId: peer,
              threadId: scoped("current"),
              formerThreadIds: [scoped("old")],
              showInSidebar,
            },
          ],
          { remote: { hostId: owner, displayName: "Owner", memberHostIds: { [peer]: hostId } } },
        );
        if (hostId !== "local") room.members[0]!.remote = remote;
        return room;
      };
      const row = (name: string, parent?: string) => {
        const summary = makeSummary(target(name), {
          hostId,
          running: true,
          parent: parent ? target(parent) : null,
        });
        if (hostId === "local") return summary;
        return {
          ...summary,
          projectionValues: {
            ...summary.projectionValues,
            threadReference: { hostId, threadId: name },
            remoteHost: remote,
          },
        };
      };
      const list = makeList([
        row("current"),
        row("child", "current"),
        row("grand", "child"),
        row("old"),
        row("old-child", "old"),
      ]);
      const state = {
        pinnedSessionIds: [],
        archivedSessionIds: [],
        archivedFilter: "default",
      } as const;
      for (const visible of [false, true]) {
        const room = roomFor(visible);
        const rooms = deriveSidebarGroupRooms([room], list);
        const hidden = visible ? [] : [target("current"), target("child"), target("grand")];
        expect(rooms[0]?.memberThreadIds).toEqual([target("current")]);
        expect(rooms[0]?.members?.[0]?.formerThreadIds).toEqual([target("old")]);
        expect(new Set(rooms[0]?.hiddenMemberThreadIds)).toEqual(new Set(hidden));
        expect(collectHiddenGroupThreadIds([room], list)).toEqual(new Set(hidden));
        expect(deriveSidebarGroupRooms([room])[0]?.hiddenMemberThreadIds).toEqual(
          visible ? [] : [target("current")],
        );
        const activity = deriveActivityView(list, state, new Map(), rooms);
        expect(activity.rows.map((node) => node.id).sort()).toEqual(
          visible ? [target("current"), target("old")].sort() : [],
        );
        expect(activity.entries.filter((entry) => entry.kind === "group")).toHaveLength(1);
        expect(isGroupDelegatedSession(SessionId(target("child")), [room], list)).toBe(true);
        expect(isGroupDelegatedSession(SessionId(target("grand")), [room], list)).toBe(true);
        expect(isGroupDelegatedSession(SessionId(target("old-child")), [room], list)).toBe(true);
        expect(isGroupDelegatedSession(SessionId(target("current")), [room], list)).toBe(false);
        expect(isGroupDelegatedSession(SessionId(target("old")), [room], list)).toBe(false);
      }
    },
  );

  it("aggregates member and subsession activity and returns to quiet when all finish", () => {
    const room = makeRoom("room-act", "Ops", [
      { memberId: "m-1", threadId: "t-1", showInSidebar: false },
      { memberId: "m-2", threadId: "t-2", showInSidebar: false },
    ]);

    const activeList = makeList([
      makeSummary("t-1", { running: false }),
      makeSummary("t-2", { running: true }),
      makeSummary("sub-1", { parent: "t-1", running: true }),
      makeSummary("sub-2", { parent: "sub-1", running: false }),
    ]);
    const activeStatuses = makeStatuses([
      [
        "sub-2",
        {
          running: false,
          pendingInteraction: {
            key: "q-1",
            kind: "question",
            sessionId: SessionId("sub-2"),
          },
        },
      ],
    ]);

    const activeSummary = deriveRoomActivity(room, activeList, activeStatuses);
    expect(activeSummary.activeCount).toBe(2);
    expect(activeSummary.memberRunningCount).toBe(1);
    expect(activeSummary.memberNeedsYouCount).toBe(0);
    expect(activeSummary.subsessionRunningCount).toBe(1);
    expect(activeSummary.subsessionNeedsYouCount).toBe(1);
    expect(activeSummary.subsessionTotalCount).toBe(2);
    expect(activeSummary.runningCount).toBe(2);
    expect(activeSummary.needsYouCount).toBe(1);

    // Once members and subsessions all complete, counts drop back to 0.
    const quietList = makeList([
      makeSummary("t-1", { running: false }),
      makeSummary("t-2", { running: false }),
      makeSummary("sub-1", { parent: "t-1", running: false }),
      makeSummary("sub-2", { parent: "sub-1", running: false }),
    ]);
    const quietSummary = deriveRoomActivity(room, quietList, new Map());
    expect(quietSummary.runningCount).toBe(0);
    expect(quietSummary.needsYouCount).toBe(0);
    expect(quietSummary.subsessionTotalCount).toBe(2);
  });

  it("counts a seat's earlier bound threads' descendants as delegated and keeps earlier roots in room activity", () => {
    const room = makeRoom("room-former", "Former Seats", [
      {
        memberId: "m-1",
        threadId: "t-current",
        formerThreadIds: ["t-old"],
        showInSidebar: false,
      },
    ]);
    const list = makeList([
      makeSummary("t-current", { updatedAt: 100 }),
      makeSummary("t-old", { running: true, updatedAt: 120 }),
      makeSummary("old-child", { parent: "t-old", running: true, updatedAt: 300 }),
      makeSummary("old-grandchild", { parent: "old-child", updatedAt: 400 }),
    ]);
    const statuses = makeStatuses([
      ["t-old", { running: true }],
      ["old-child", { running: true }],
      [
        "old-grandchild",
        {
          pendingInteraction: {
            key: "req-former",
            kind: "question",
            sessionId: SessionId("old-grandchild"),
          },
        },
      ],
    ]);

    const delegated = deriveRoomDelegatedThreads(room, list, statuses);
    expect(delegated.items.map((item) => [item.threadId, item.memberId, item.status])).toEqual([
      [SessionId("old-grandchild"), "m-1", "needsYou"],
      [SessionId("old-child"), "m-1", "running"],
    ]);
    expect(delegated.items.some((item) => item.threadId === SessionId("t-old"))).toBe(false);
    expect(delegated.runningCount).toBe(1);
    expect(delegated.needsYouCount).toBe(1);
    expect(delegated.totalCount).toBe(2);
    expect(delegated.activeSubsessionsByMember["m-1"]).toEqual({
      totalCount: 2,
      runningCount: 1,
      needsYouCount: 1,
      activeCount: 2,
    });

    const activity = deriveRoomActivity(room, list, statuses);
    expect(activity.activeCount).toBe(1);
    expect(activity.memberRunningCount).toBe(0);
    expect(activity.runningCount).toBe(2);
    expect(activity.needsYouCount).toBe(1);
    expect(activity.subsessionRunningCount).toBe(1);
    expect(activity.subsessionNeedsYouCount).toBe(1);
    expect(activity.subsessionTotalCount).toBe(2);
  });

  it("keeps an earlier seat thread with a former parent out of delegated lists and counts its activity once", () => {
    const room = makeRoom("room-former-chain", "Former Chain", [
      {
        memberId: "m-1",
        threadId: "t-current",
        formerThreadIds: ["t-old-a", "t-old-b"],
        showInSidebar: false,
      },
    ]);
    const list = makeList([
      makeSummary("t-current", { updatedAt: 100 }),
      makeSummary("t-old-a", { updatedAt: 110 }),
      makeSummary("t-old-b", { parent: "t-old-a", running: true, updatedAt: 120 }),
      makeSummary("old-b-child", { parent: "t-old-b", running: true, updatedAt: 300 }),
    ]);
    const statuses = makeStatuses([
      ["t-old-b", { running: true }],
      ["old-b-child", { running: true }],
    ]);

    const delegated = deriveRoomDelegatedThreads(room, list, statuses);
    expect(delegated.items.map((item) => item.threadId)).toEqual([SessionId("old-b-child")]);
    expect(delegated.items[0]).toMatchObject({ memberId: "m-1", depth: 1 });
    expect(delegated.runningCount).toBe(1);
    expect(delegated.needsYouCount).toBe(0);
    expect(delegated.totalCount).toBe(1);
    expect(delegated.activeSubsessionsByMember["m-1"]).toEqual({
      totalCount: 1,
      runningCount: 1,
      needsYouCount: 0,
      activeCount: 1,
    });

    const activity = deriveRoomActivity(room, list, statuses);
    expect(activity.runningCount).toBe(2);
    expect(activity.needsYouCount).toBe(0);
    expect(activity.subsessionRunningCount).toBe(1);
    expect(activity.subsessionTotalCount).toBe(1);
  });

  it("counts a former seat thread waiting for input once without treating it as a delegated subsession", () => {
    const room = makeRoom("room-former-question", "Former Question", [
      {
        memberId: "m-1",
        threadId: "t-current",
        formerThreadIds: ["t-old-a", "t-old-b"],
        showInSidebar: false,
      },
    ]);
    const list = makeList([
      makeSummary("t-current", { updatedAt: 100 }),
      makeSummary("t-old-a", { updatedAt: 110 }),
      makeSummary("t-old-b", { parent: "t-old-a", updatedAt: 120 }),
    ]);
    const statuses = makeStatuses([
      [
        "t-old-b",
        {
          running: false,
          pendingInteraction: {
            key: "req-former-chain",
            kind: "question",
            sessionId: SessionId("t-old-b"),
          },
        },
      ],
    ]);

    const delegated = deriveRoomDelegatedThreads(room, list, statuses);
    expect(delegated.items).toEqual([]);
    expect(delegated.needsYouCount).toBe(0);
    expect(delegated.totalCount).toBe(0);
    expect(delegated.activeSubsessionsByMember).toEqual({});

    const activity = deriveRoomActivity(room, list, statuses);
    expect(activity.needsYouCount).toBe(1);
    expect(activity.runningCount).toBe(0);
    expect(activity.subsessionNeedsYouCount).toBe(0);
    expect(activity.subsessionTotalCount).toBe(0);
  });

  it("keeps an earlier seat thread beneath a current member thread out of delegated lists", () => {
    const room = makeRoom("room-former-below-current", "Former Below Current", [
      {
        memberId: "m-1",
        threadId: "t-current",
        formerThreadIds: ["t-old-b"],
        showInSidebar: false,
      },
    ]);
    const list = makeList([
      makeSummary("t-current", { updatedAt: 100 }),
      makeSummary("t-old-b", { parent: "t-current", running: true, updatedAt: 120 }),
      makeSummary("old-b-child", { parent: "t-old-b", running: true, updatedAt: 300 }),
    ]);
    const statuses = makeStatuses([
      ["t-old-b", { running: true }],
      ["old-b-child", { running: true }],
    ]);

    const delegated = deriveRoomDelegatedThreads(room, list, statuses);
    expect(delegated.items.map((item) => item.threadId)).toEqual([SessionId("old-b-child")]);
    expect(delegated.runningCount).toBe(1);
    expect(delegated.totalCount).toBe(1);
    expect(delegated.activeSubsessionsByMember["m-1"]).toEqual({
      totalCount: 1,
      runningCount: 1,
      needsYouCount: 0,
      activeCount: 1,
    });

    const activity = deriveRoomActivity(room, list, statuses);
    expect(activity.runningCount).toBe(2);
    expect(activity.subsessionRunningCount).toBe(1);
    expect(activity.subsessionTotalCount).toBe(1);
  });

  it("finds owning room for direct members and multi-level descendants", () => {
    const room = makeRoom("room-ret", "Release", [
      { memberId: "m-1", threadId: "t-1", showInSidebar: false },
    ]);
    const list = makeList([
      makeSummary("t-1"),
      makeSummary("c-1", { parent: "t-1" }),
      makeSummary("g-1", { parent: "c-1" }),
      makeSummary("other"),
    ]);

    expect(findRoomForThreadOrDescendant([room], SessionId("t-1"), list)?.roomId).toBe("room-ret");
    expect(findRoomForThreadOrDescendant([room], SessionId("c-1"), list)?.roomId).toBe("room-ret");
    expect(findRoomForThreadOrDescendant([room], SessionId("g-1"), list)?.roomId).toBe("room-ret");
    expect(findRoomForThreadOrDescendant([room], SessionId("other"), list)).toBeUndefined();
  });

  it("hides current member trees and keeps former member trees visible when reconciling the session list", () => {
    const room = makeRoom("room-sync", "Sync", [
      { memberId: "m-1", threadId: "t-1", formerThreadIds: ["former-1"], showInSidebar: false },
    ]);
    const groupStore = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => false,
      markMemberSessionsRead: () => {},
    });
    groupStore.store.update((draft) => {
      draft.rooms = [room];
      draft.listStatus = "ready";
    });
    const list1 = makeList([makeSummary("t-1"), makeSummary("child-1", { parent: "t-1" })]);
    groupStore.reconcileSessionList(list1);
    expect(groupStore.sidebarRooms.getSnapshot()[0]?.hiddenMemberThreadIds).toEqual([
      SessionId("child-1"),
      SessionId("t-1"),
    ]);

    const list2 = makeList([
      makeSummary("t-1"),
      makeSummary("child-1", { parent: "t-1" }),
      makeSummary("grand-1", { parent: "child-1" }),
      makeSummary("former-1"),
      makeSummary("former-child", { parent: "former-1" }),
    ]);
    groupStore.reconcileSessionList(list2);
    expect(groupStore.sidebarRooms.getSnapshot()[0]?.hiddenMemberThreadIds).toEqual([
      SessionId("child-1"),
      SessionId("grand-1"),
      SessionId("t-1"),
    ]);
    groupStore.dispose();
  });

  it("resolves direct member vs delegated descendant origin and tracks return banner dismissal in GroupStore", () => {
    const room = makeRoom("room-banner", "Alpha Squad", [
      { memberId: "m-1", threadId: "t-1", displayName: "Alice", showInSidebar: false },
    ]);
    const groupStore = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => false,
      markMemberSessionsRead: () => {},
    });
    groupStore.store.update((draft) => {
      draft.rooms = [room];
      draft.listStatus = "ready";
    });
    const list = makeList([
      makeSummary("t-1"),
      makeSummary("child-1", { parent: "t-1" }),
      makeSummary("grand-1", { parent: "child-1" }),
    ]);

    // Origin resolution distinguishes direct member vs delegated grandchild.
    expect(resolveThreadGroupOrigin([room], SessionId("t-1"), list)).toEqual({
      room,
    });
    const grandOrigin = resolveThreadGroupOrigin([room], SessionId("grand-1"), list);
    expect(grandOrigin?.room.roomId).toBe("room-banner");
    expect(grandOrigin?.delegatedByMember?.memberId).toBe("m-1");
    expect(grandOrigin?.delegatedByMember?.displayName).toBe("Alice");

    // Jumping to a descendant sets return context and clears prior dismissal for that thread.
    groupStore.jumpToMemberThread("room-banner", "grand-1");
    expect(groupStore.store.getSnapshot().returnToGroupRoomId).toBe("room-banner");
    expect(groupStore.store.getSnapshot().returnToGroupThreadId).toBe("grand-1");
    expect(resolveThreadGroupOrigin([room], SessionId("grand-1"), list, "room-banner")).toEqual({
      room,
      delegatedByMember: room.members[0],
    });

    groupStore.dismissReturnBanner("room-banner", "grand-1");
    expect(groupStore.store.getSnapshot().dismissedReturnKeys).toContain("room-banner:grand-1");
    groupStore.dispose();
  });

  it("maintains bilingual subsession locale copy and full key parity", () => {
    expect(groupsZh["subsessions.delegatedBy"]).toBe("由 {name} 委派");
    expect(groupsEn["subsessions.delegatedBy"]).toBe("Delegated by {name}");
    expect(groupsZh["subsessions.showAll"]).toBe("显示全部 ({count})");
    expect(groupsEn["subsessions.showAll"]).toBe("Show all ({count})");
    expect(groupsZh["subsessions.memberMixedTooltip"]).toBe(
      "{needsYou} 个子会话待输入 · {running} 个运行中",
    );
    expect(groupsEn["subsessions.memberMixedTooltip"]).toBe(
      "Subsessions: {needsYou} needs input · {running} running",
    );
    expect(groupsZh["returnBanner.backDelegated"]).toBe("← 返回群聊「{title}」· 由 {member} 委派");
    expect(groupsEn["returnBanner.backDelegated"]).toBe(
      "← Back to {title} · Delegated by {member}",
    );
    for (const key of Object.keys(groupsEn) as GroupsLocaleKey[]) {
      expect(typeof groupsZh[key]).toBe("string");
      expect(groupsZh[key].length).toBeGreaterThan(0);
    }
  });

  it("caps collapsed inactive history to the 10 most recently updated items without old failures crowding out recent completions", () => {
    const room = makeRoom("room-many", "Many Subsessions", [
      { memberId: "m-alice", threadId: "t-alice", displayName: "Alice", showInSidebar: false },
    ]);
    const rows: SessionSummary[] = [
      makeSummary("t-alice", { updatedAt: 100 }),
      makeSummary("active-needs", { title: "Approve deploy", parent: "t-alice", updatedAt: 9_000 }),
      makeSummary("active-run", {
        title: "Run integration suite",
        parent: "t-alice",
        running: true,
        updatedAt: 8_900,
      }),
    ];
    // 11 older failed items (updatedAt 1_100..2_100)
    for (let i = 1; i <= 11; i += 1) {
      rows.push(
        makeSummary(`old-failed-${String(i).padStart(2, "0")}`, {
          title: `Old failure ${i}`,
          parent: "t-alice",
          failed: true,
          updatedAt: 1_000 + i * 100,
        }),
      );
    }
    // 3 newer completed items (updatedAt 5_100..5_300)
    for (let i = 1; i <= 3; i += 1) {
      rows.push(
        makeSummary(`recent-done-${String(i).padStart(2, "0")}`, {
          title: `Recent completion ${i}`,
          parent: "t-alice",
          updatedAt: 5_000 + i * 100,
        }),
      );
    }
    const statuses = makeStatuses([
      [
        "active-needs",
        {
          running: false,
          pendingInteraction: {
            key: "req-many",
            kind: "approval",
            sessionId: SessionId("active-needs"),
          },
        },
      ],
    ]);

    const summary = deriveRoomDelegatedThreads(room, makeList(rows), statuses);
    expect(summary.totalCount).toBe(16);
    expect(summary.activeCount).toBe(2);
    expect(DEFAULT_HISTORY_SUBSESSIONS_LIMIT).toBe(10);

    const collapsed = selectVisibleSubsessions(summary.items, false);
    expect(collapsed).toHaveLength(12);
    // Keeps both active items + the 3 newest completed items + the 7 newest failed items,
    // output in display order (needsYou > running > failed > completed).
    expect(collapsed.map((item) => item.threadId)).toEqual([
      SessionId("active-needs"),
      SessionId("active-run"),
      SessionId("old-failed-11"),
      SessionId("old-failed-10"),
      SessionId("old-failed-09"),
      SessionId("old-failed-08"),
      SessionId("old-failed-07"),
      SessionId("old-failed-06"),
      SessionId("old-failed-05"),
      SessionId("recent-done-03"),
      SessionId("recent-done-02"),
      SessionId("recent-done-01"),
    ]);

    expect(selectVisibleSubsessions(summary.items, true)).toHaveLength(16);
  });

  it("carries each delegated thread's own Harness and Role metadata separately from the delegating member", () => {
    const memberRole: ThreadRoleSnapshot = {
      slug: "lead",
      name: "Tech Lead",
      avatar: "builtin:pm-otter",
      accentColor: "stone",
    };
    const childRole: ThreadRoleSnapshot = {
      slug: "frontend",
      name: "Frontend Designer",
      avatar: "builtin:frontend-otter",
      accentColor: "rose",
    };
    const room = makeRoom("room-ident", "Design Squad", [
      { memberId: "m-lead", threadId: "t-lead", displayName: "Lead", showInSidebar: false },
    ]);
    room.members[0]!.roleSnapshot = memberRole;

    const list = makeList([
      makeSummary("t-lead", { title: "Lead root", updatedAt: 100 }),
      makeSummary("sub-role", {
        title: "UI polish",
        parent: "t-lead",
        running: true,
        updatedAt: 300,
        harnessIdentity: { id: "antigravity", name: "Antigravity" },
        roleSnapshot: childRole,
      }),
      makeSummary("sub-plain", {
        title: "Verify build",
        parent: "t-lead",
        running: true,
        updatedAt: 200,
        harnessIdentity: { id: "codex", name: "Codex" },
      }),
    ]);

    const derived = deriveRoomDelegatedThreads(room, list, new Map());
    expect(derived.items).toHaveLength(2);
    expect(derived.items[0]).toMatchObject({
      threadId: SessionId("sub-role"),
      roleSnapshot: memberRole,
      threadHarnessId: "antigravity",
      threadHarnessName: "Antigravity",
      threadRoleSnapshot: childRole,
    });
    expect(derived.items[1]).toMatchObject({
      threadId: SessionId("sub-plain"),
      roleSnapshot: memberRole,
      threadHarnessId: "codex",
      threadHarnessName: "Codex",
    });
    expect(derived.items[1]?.threadRoleSnapshot).toBeUndefined();
  });

  it("tracks remote member delegated subsessions, former-seat activity, hidden sets, and return origin inside a local mixed room", () => {
    const remoteHostId = "remote-peer:peer-1";
    const remoteMemberId = `web-remote:${Buffer.from(JSON.stringify([remoteHostId, "t-rem"])).toString("base64url")}`;
    const remoteFormerId = `web-remote:${Buffer.from(JSON.stringify([remoteHostId, "t-rem-old"])).toString("base64url")}`;
    const remoteChildId = `web-remote:${Buffer.from(JSON.stringify([remoteHostId, "t-rem-child"])).toString("base64url")}`;
    const remoteGrandchildId = `web-remote:${Buffer.from(JSON.stringify([remoteHostId, "t-rem-grand"])).toString("base64url")}`;

    const makeMixedRoom = (remoteVisible: boolean) =>
      makeRoom("room-local-mixed", "Mixed Squad", [
        { memberId: "m-local", threadId: "t-local", displayName: "Local", showInSidebar: false },
        {
          memberId: "m-remote",
          threadId: remoteMemberId,
          hostId: remoteHostId,
          formerThreadIds: [remoteFormerId],
          displayName: "Remote Peer 1",
          showInSidebar: remoteVisible,
        },
      ]);

    const list = makeList([
      makeSummary("t-local", { title: "Local Root" }),
      makeSummary("t-local-child", { title: "Local Child", parent: "t-local" }),
      makeSummary(remoteMemberId, { title: "Remote Root", hostId: remoteHostId }),
      makeSummary(remoteFormerId, {
        title: "Remote Former Root",
        hostId: remoteHostId,
        running: true,
      }),
      makeSummary(remoteChildId, {
        title: "Remote Child",
        parent: remoteMemberId,
        hostId: remoteHostId,
        running: true,
      }),
      makeSummary(remoteGrandchildId, {
        title: "Remote Grandchild",
        parent: remoteChildId,
        hostId: remoteHostId,
      }),
      // Cross-host collision with another peer must not be attributed.
      makeSummary("collision-other-peer", {
        title: "Wrong Peer Child",
        parent: remoteMemberId,
        hostId: "remote-peer:peer-2",
        running: true,
      }),
    ]);

    const hiddenRoom = makeMixedRoom(false);
    const hiddenIds = collectHiddenGroupThreadIds([hiddenRoom], list);
    expect([...hiddenIds].sort()).toEqual(
      ["t-local", "t-local-child", remoteChildId, remoteGrandchildId, remoteMemberId].sort(),
    );

    const visibleRoom = makeMixedRoom(true);
    const hiddenOnlyLocal = collectHiddenGroupThreadIds([visibleRoom], list);
    expect([...hiddenOnlyLocal].sort()).toEqual(["t-local", "t-local-child"]);

    const delegated = deriveRoomDelegatedThreads(hiddenRoom, list, new Map());
    expect(delegated.items.map((item) => item.threadId).sort()).toEqual(
      ["t-local-child", remoteChildId, remoteGrandchildId].sort(),
    );
    expect(delegated.activeSubsessionsByMember["m-remote"]).toEqual({
      totalCount: 2,
      runningCount: 1,
      needsYouCount: 0,
      activeCount: 1,
    });

    const activity = deriveRoomActivity(hiddenRoom, list, new Map());
    // 1 running delegated child (remoteChildId) + 1 running former remote seat (remoteFormerId)
    expect(activity.runningCount).toBe(2);

    const origin = resolveThreadGroupOrigin([hiddenRoom], SessionId(remoteGrandchildId), list);
    expect(origin?.room.roomId).toBe("room-local-mixed");
    expect(origin?.delegatedByMember?.memberId).toBe("m-remote");
  });

  it("excludes archived delegated subsessions and archived former seats while preserving unarchived grandchildren", () => {
    const room = makeRoom("room-archive-filter", "Archive Filter Room", [
      {
        memberId: "m-reviewer",
        threadId: "t-reviewer",
        formerThreadIds: ["t-reviewer-former"],
        displayName: "Reviewer",
      },
    ]);

    const list = makeList([
      makeSummary("t-reviewer", { title: "Reviewer Root" }),
      makeSummary("t-reviewer-former", { title: "Former Seat", running: true }),
      makeSummary("sub-archived-stale", {
        title: "Archived Delegated Subsession",
        parent: "t-reviewer",
        running: true,
        updatedAt: 3_000,
      }),
      makeSummary("sub-live-grandchild", {
        title: "Unarchived Grandchild",
        parent: "sub-archived-stale",
        running: false,
        updatedAt: 4_000,
      }),
      makeSummary("sub-active", {
        title: "Active Subsession",
        parent: "t-reviewer",
        running: false,
        updatedAt: 2_000,
      }),
    ]);

    const statuses = makeStatuses([
      ["t-reviewer-former", { running: true }],
      ["sub-archived-stale", { running: true }],
      ["sub-active", { running: false }],
    ]);

    const archivedIds = [SessionId("sub-archived-stale"), SessionId("t-reviewer-former")];

    const delegated = deriveRoomDelegatedThreads(room, list, statuses, archivedIds);
    expect(delegated.items.map((item) => item.threadId)).toEqual([
      SessionId("sub-live-grandchild"),
      SessionId("sub-active"),
    ]);
    expect(delegated.runningCount).toBe(0);
    expect(delegated.activeCount).toBe(0);
    expect(delegated.totalCount).toBe(2);
    expect(delegated.activeSubsessionsByMember["m-reviewer"]).toEqual({
      totalCount: 2,
      runningCount: 0,
      needsYouCount: 0,
      activeCount: 0,
    });

    const activity = deriveRoomActivity(room, list, statuses, archivedIds);
    expect(activity.runningCount).toBe(0);
    expect(activity.subsessionRunningCount).toBe(0);
    expect(activity.subsessionTotalCount).toBe(2);
  });
});
