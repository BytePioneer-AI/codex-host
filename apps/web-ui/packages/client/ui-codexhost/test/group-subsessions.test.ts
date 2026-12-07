// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GroupRoom } from "@codexhost/shared-contracts";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type {
  SessionStatus,
  SessionStatusSnapshot,
} from "@deepseek-ai/dsh-client-ui-session/client";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { PortalContainerProvider } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { SessionId } from "@deepseek-ai/dsh-session/types";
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
  GroupSubsessionsMenu,
  selectVisibleSubsessions,
} from "../src/client/groups/GroupSubsessionsMenu.tsx";
import {
  en as groupsEn,
  zh as groupsZh,
  type GroupsLocaleKey,
} from "../src/client/groups/locales.ts";
import { ReturnToGroupBanner } from "../src/client/groups/ReturnToGroupBanner.tsx";
import { GroupStore } from "../src/client/groups/store.ts";

function makeRoom(
  roomId: string,
  title: string,
  members: ReadonlyArray<{
    readonly memberId: string;
    readonly threadId: string;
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

  it("syncs hidden recursive descendants into GroupStore.sidebarRooms via reconcileSessionList", () => {
    const room = makeRoom("room-sync", "Sync", [
      { memberId: "m-1", threadId: "t-1", showInSidebar: false },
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
    ]);
    groupStore.reconcileSessionList(list2);
    expect(groupStore.sidebarRooms.getSnapshot()[0]?.hiddenMemberThreadIds).toEqual([
      SessionId("child-1"),
      SessionId("grand-1"),
      SessionId("t-1"),
    ]);
    groupStore.dispose();
  });

  it("renders ReturnToGroupBanner with delegating member for descendants and plain label for direct members", () => {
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
    const sessionsList = createSnapshotStore(
      makeList([
        makeSummary("t-1"),
        makeSummary("child-1", { parent: "t-1" }),
        makeSummary("grand-1", { parent: "child-1" }),
      ]),
    );
    const makeT = (dict: Record<GroupsLocaleKey, string>) =>
      ((key: GroupsLocaleKey, params?: Record<string, string | number>) => {
        let text = dict[key];
        if (params) {
          for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
        }
        return text;
      }) as TranslateNS<"codexhostGroups">;
    const tZh = makeT(groupsZh);
    const tEn = makeT(groupsEn);

    // Origin resolution distinguishes direct member vs delegated grandchild.
    expect(resolveThreadGroupOrigin([room], SessionId("t-1"), sessionsList.getSnapshot())).toEqual({
      room,
    });
    expect(
      resolveThreadGroupOrigin([room], SessionId("grand-1"), sessionsList.getSnapshot())
        ?.delegatedByMember?.displayName,
    ).toBe("Alice");

    // 1. Direct member thread keeps plain back label without delegator suffix.
    const directHtml = renderToStaticMarkup(
      createElement(ReturnToGroupBanner, {
        sessionId: SessionId("t-1"),
        groupStore,
        sessionsList,
        t: tZh,
      }),
    );
    expect(directHtml).toContain('data-return-to-group="room-banner"');
    expect(directHtml).toContain("← 返回群聊「Alpha Squad」");
    expect(directHtml).not.toContain("委派");
    expect(directHtml).not.toContain("data-return-delegated-by");

    // 2. Delegated grandchild shows delegating member in ZH & EN (including after jumpToMemberThread).
    groupStore.jumpToMemberThread("room-banner", "grand-1");
    const grandZhHtml = renderToStaticMarkup(
      createElement(ReturnToGroupBanner, {
        sessionId: SessionId("grand-1"),
        groupStore,
        sessionsList,
        t: tZh,
      }),
    );
    expect(grandZhHtml).toContain('data-return-to-group="room-banner"');
    expect(grandZhHtml).toContain('data-return-delegated-by="m-1"');
    expect(grandZhHtml).toContain("← 返回群聊「Alpha Squad」· 由 Alice 委派");

    const grandEnHtml = renderToStaticMarkup(
      createElement(ReturnToGroupBanner, {
        sessionId: SessionId("grand-1"),
        groupStore,
        sessionsList,
        t: tEn,
      }),
    );
    expect(grandEnHtml).toContain("← Back to Alpha Squad · Delegated by Alice");

    groupStore.dismissReturnBanner("room-banner", "grand-1");
    const dismissedHtml = renderToStaticMarkup(
      createElement(ReturnToGroupBanner, {
        sessionId: SessionId("grand-1"),
        groupStore,
        sessionsList,
        t: tZh,
      }),
    );
    expect(dismissedHtml).toBe("");
    groupStore.dispose();
  });

  it("renders GroupSubsessionsMenu across empty, active, and idle states with bilingual copy", () => {
    const room = makeRoom("room-hdr", "Design", [
      { memberId: "m-1", threadId: "t-1", displayName: "Architect", showInSidebar: false },
    ]);
    const t = ((key: GroupsLocaleKey, params?: Record<string, string | number>) => {
      let text = groupsEn[key];
      if (params) {
        for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
      }
      return text;
    }) as TranslateNS<"codexhostGroups">;

    const renderMenu = (summary: ReturnType<typeof deriveRoomDelegatedThreads>) =>
      renderToStaticMarkup(
        createElement(
          PortalContainerProvider,
          { container: {} as HTMLElement },
          createElement(GroupSubsessionsMenu, {
            roomId: room.roomId,
            summary,
            onOpenSubsession: () => {},
            t,
          }),
        ),
      );

    // 1. Never delegated -> renders nothing.
    const emptySummary = deriveRoomDelegatedThreads(
      room,
      makeList([makeSummary("t-1")]),
      new Map(),
    );
    expect(renderMenu(emptySummary)).toBe("");

    // 2. Active subsessions -> dynamic status pill.
    const activeSummary = deriveRoomDelegatedThreads(
      room,
      makeList([
        makeSummary("t-1"),
        makeSummary("sub-1", { title: "Draft schema", parent: "t-1", running: true }),
        makeSummary("sub-2", { title: "Review PR", parent: "t-1", running: true }),
      ]),
      new Map(),
    );
    const activeHtml = renderMenu(activeSummary);
    expect(activeHtml).toContain('data-group-subsessions-trigger="active"');
    expect(activeHtml).toContain("2 running");

    // 3. All completed -> quiet idle icon button.
    const idleSummary = deriveRoomDelegatedThreads(
      room,
      makeList([
        makeSummary("t-1"),
        makeSummary("sub-1", { title: "Draft schema", parent: "t-1", running: false }),
      ]),
      new Map(),
    );
    const idleHtml = renderMenu(idleSummary);
    expect(idleHtml).toContain('data-group-subsessions-trigger="idle"');
    expect(idleHtml).not.toContain("running");

    // Locale key parity & delegation copy check for both locales.
    expect(groupsZh["subsessions.delegatedBy"]).toBe("由 {name} 委派");
    expect(groupsEn["subsessions.delegatedBy"]).toBe("Delegated by {name}");
    expect(groupsZh["subsessions.showAll"]).toBe("显示全部 ({count})");
    expect(groupsEn["subsessions.showAll"]).toBe("Show all ({count})");
    expect(groupsZh["returnBanner.backDelegated"]).toBe("← 返回群聊「{title}」· 由 {member} 委派");
    expect(groupsEn["returnBanner.backDelegated"]).toBe(
      "← Back to {title} · Delegated by {member}",
    );
    for (const key of Object.keys(groupsEn) as GroupsLocaleKey[]) {
      expect(typeof groupsZh[key]).toBe("string");
      expect(groupsZh[key].length).toBeGreaterThan(0);
    }
  });

  it("collapses inactive history beyond 10 items, expands via Show all, and resets on close or room switch", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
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
      makeSummary("hist-failed", {
        title: "Failed migration check",
        parent: "t-alice",
        failed: true,
        updatedAt: 5_000,
      }),
    ];
    for (let i = 1; i <= 14; i += 1) {
      rows.push(
        makeSummary(`hist-${String(i).padStart(2, "0")}`, {
          title: `History task ${i}`,
          parent: "t-alice",
          updatedAt: 1_000 + i * 100,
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
    expect(summary.totalCount).toBe(17);
    expect(summary.activeCount).toBe(2);
    expect(DEFAULT_HISTORY_SUBSESSIONS_LIMIT).toBe(10);
    expect(selectVisibleSubsessions(summary.items, false)).toHaveLength(12);
    expect(selectVisibleSubsessions(summary.items, true)).toHaveLength(17);

    const makeT = (dict: Record<GroupsLocaleKey, string>) =>
      ((key: GroupsLocaleKey, params?: Record<string, string | number>) => {
        let text = dict[key];
        if (params) {
          for (const [k, v] of Object.entries(params)) text = text.replaceAll(`{${k}}`, String(v));
        }
        return text;
      }) as TranslateNS<"codexhostGroups">;

    const host = document.createElement("div");
    const portal = document.createElement("div");
    document.body.append(host, portal);
    const root = createRoot(host);

    const renderWith = (roomId: string, t: TranslateNS<"codexhostGroups">) => {
      act(() => {
        root.render(
          createElement(
            PortalContainerProvider,
            { container: portal },
            createElement(GroupSubsessionsMenu, {
              roomId,
              summary,
              onOpenSubsession: () => {},
              t,
            }),
          ),
        );
      });
    };

    try {
      renderWith("room-many", makeT(groupsZh));
      const trigger = host.querySelector<HTMLButtonElement>(
        '[data-group-subsessions-trigger="active"]',
      );
      expect(trigger).not.toBeNull();

      // Open Popover -> default collapsed: 2 active + 10 history = 12 rows + "显示全部 (17)".
      act(() => {
        trigger!.click();
      });
      expect(portal.querySelectorAll("[data-group-subsession-item]")).toHaveLength(12);
      const showAllBtn = portal.querySelector<HTMLButtonElement>(
        "[data-group-subsessions-show-all]",
      );
      expect(showAllBtn?.textContent).toBe("显示全部 (17)");

      // Click "显示全部 (17)" -> renders all 17 rows and removes button.
      act(() => {
        showAllBtn!.click();
      });
      expect(portal.querySelectorAll("[data-group-subsession-item]")).toHaveLength(17);
      expect(portal.querySelector("[data-group-subsessions-show-all]")).toBeNull();

      // Close and reopen Popover -> resets back to collapsed (12 rows + button).
      act(() => {
        trigger!.click();
      });
      expect(portal.querySelector("[data-group-subsessions-popover]")).toBeNull();
      act(() => {
        trigger!.click();
      });
      expect(portal.querySelectorAll("[data-group-subsession-item]")).toHaveLength(12);
      expect(portal.querySelector("[data-group-subsessions-show-all]")?.textContent).toBe(
        "显示全部 (17)",
      );

      // Expand again, then switch roomId -> closes and resets to collapsed in EN too.
      act(() => {
        portal.querySelector<HTMLButtonElement>("[data-group-subsessions-show-all]")!.click();
      });
      expect(portal.querySelectorAll("[data-group-subsession-item]")).toHaveLength(17);
      renderWith("room-other", makeT(groupsEn));
      expect(portal.querySelector("[data-group-subsessions-popover]")).toBeNull();
      act(() => {
        host.querySelector<HTMLButtonElement>('[data-group-subsessions-trigger="active"]')!.click();
      });
      expect(portal.querySelectorAll("[data-group-subsession-item]")).toHaveLength(12);
      expect(portal.querySelector("[data-group-subsessions-show-all]")?.textContent).toBe(
        "Show all (17)",
      );
    } finally {
      act(() => {
        root.unmount();
      });
      host.remove();
      portal.remove();
    }
  });
});
