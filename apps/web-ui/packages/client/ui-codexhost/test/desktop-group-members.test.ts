// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { harnessIdSchema, hostThreadIdSchema, type GroupRoom } from "@codexhost/shared-contracts";
import { createDesktopStores } from "../src/client/desktop-surfaces/stores.ts";
import { visibleRoomMembers } from "../src/client/groups/derive.ts";
import { memberSortTransition } from "../src/client/groups/SortableMemberList.tsx";
import {
  buildDelegatedBranchTree,
  createMemberOrder,
  deriveActiveMemberRoomId,
  deriveHideableMemberThreadIds,
  deriveSidebarGroupMembers,
  orderMemberDelegatedThreads,
  type DelegatedThreadBranch,
} from "../src/client/groups/group-members.ts";
import {
  deriveRoomDelegatedThreads,
  type GroupDelegatedThreadItem,
} from "../src/client/groups/subsessions.ts";
import type { SessionStatusSnapshot } from "@deepseek-ai/dsh-client-ui-session/client";
import type {
  SessionListState,
  SessionSummary,
} from "@deepseek-ai/dsh-api-session-controller/client";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { DesktopSurfacesAdapter } from "../src/client/desktop-surfaces/types.ts";

function makeRemoteSessionId(threadId: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify(["remote-peer:peer-b", threadId]));
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return `web-remote:${btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "")}`;
}

function makeRoom(
  roomId: string,
  members: ReadonlyArray<{
    readonly memberId: string;
    readonly threadId: string;
    readonly formerThreadIds?: string[];
    readonly status?: "active" | "muted" | "removed";
    readonly showInSidebar?: boolean;
    readonly harnessId?: string;
    readonly remote?: GroupRoom["members"][number]["remote"];
  }>,
  overrides: Partial<GroupRoom> = {},
): GroupRoom {
  return {
    roomId,
    title: roomId,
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
      threadId: hostThreadIdSchema.parse(member.threadId),
      formerThreadIds: (member.formerThreadIds ?? []).map((id) => hostThreadIdSchema.parse(id)),
      handle: member.memberId,
      displayName: member.memberId,
      harnessId: harnessIdSchema.parse(member.harnessId ?? "claude-code"),
      status: member.status ?? "active",
      ...(member.showInSidebar !== undefined ? { showInSidebar: member.showInSidebar } : {}),
      ...(member.remote !== undefined ? { remote: member.remote } : {}),
      joinedAtSeq: 0,
      lastDeliveredSeq: 1,
      lastRosterVersion: 1,
      lastMemoryVersion: 0,
      createdAt: "2026-06-01T10:00:00.000Z",
    })),
    ...overrides,
  };
}

function makeSessionList(parents: Record<string, string | null>): SessionListState {
  const byId: Record<string, SessionSummary> = {};
  for (const [id, threadTreeParent] of Object.entries(parents)) {
    byId[id] = {
      id,
      displayTitle: id,
      cwd: "/workspace/demo",
      updatedAt: 1,
      running: false,
      blank: false,
      retainedBy: {},
      projectionValues: { threadTreeParent },
    } as unknown as SessionSummary;
  }
  return {
    ids: Object.keys(byId),
    byId,
    phase: "ready",
    loading: false,
    hasMore: false,
  } as unknown as SessionListState;
}

describe("group member display order", () => {
  it("syncs moves across open windows without overwriting another room or echoing a removal", () => {
    const key = "codexhost.groups.memberOrder.v1.shared";
    const first = createMemberOrder("shared");
    const second = createMemberOrder("shared");
    const other = createMemberOrder("other");
    const stopSecond = second.subscribe(() => {});
    const stopOther = other.subscribe(() => {});
    const notify = () =>
      window.dispatchEvent(
        new StorageEvent("storage", {
          key,
          storageArea: localStorage,
          newValue: localStorage.getItem(key),
        }),
      );
    try {
      first.move(["a", "b", "c", "d"], "b", "a");
      notify();
      expect(second.getSnapshot()).toEqual(["b", "a", "c", "d"]);
      expect(other.getSnapshot()).toEqual([]);
      second.move(second.getSnapshot(), "d", "c");
      expect(createMemberOrder("shared").getSnapshot()).toEqual(["b", "a", "d", "c"]);
      localStorage.removeItem(key);
      notify();
      expect(second.getSnapshot()).toEqual([]);
      expect(localStorage.getItem(key)).toBeNull();
    } finally {
      stopSecond();
      stopOther();
      localStorage.removeItem(key);
    }
  });

  it("uses motion tokens for sorting while preserving the instant layout frame and reduced motion", () => {
    expect(memberSortTransition("transform 200ms ease", false)).toBe(
      "transform var(--dsw-duration-normal) var(--dsw-ease-snappy)",
    );
    expect(memberSortTransition("transform 200ms ease", true)).toBe("none");
    expect(memberSortTransition("transform 0ms linear", false)).toBe("transform 0ms linear");
    expect(memberSortTransition(undefined, false)).toBeUndefined();
  });

  it("restores completed moves per room and ignores missing or unchanged targets", () => {
    const order = createMemberOrder("room-a");
    const ids = ["a", "b", "c"];
    order.move(ids, "c", "a");
    expect(order.getSnapshot()).toEqual(["c", "a", "b"]);
    order.move(ids, "a", "a");
    order.move(ids, "gone", "a");
    order.move(ids, "c", "gone");
    expect(createMemberOrder("room-b").getSnapshot()).toEqual([]);
    expect(createMemberOrder("room-a").getSnapshot()).toEqual(["c", "a", "b"]);
  });

  it("keeps muted seats in place when reordering the active mention shortcuts", () => {
    const order = createMemberOrder("quick-mentions");
    const roster = ["a", "muted", "b", "c"];
    order.move(["a", "b", "c"], "c", "a", roster);
    expect(createMemberOrder("quick-mentions").getSnapshot()).toEqual(["c", "muted", "a", "b"]);
  });

  it("matches saved seats once, skips removals and appends new members without changing the room", () => {
    const room = makeRoom(
      "room-a",
      [
        { memberId: "lead", threadId: "t-lead" },
        { memberId: "gone", threadId: "t-gone", status: "removed" },
        { memberId: "dev", threadId: "t-rebound", status: "muted" },
        { memberId: "new", threadId: "t-gone" },
      ],
      { leaderMemberId: "lead", unmentionedMemberId: "lead" },
    );
    const original = structuredClone(room);
    const ordered = visibleRoomMembers(room, ["gone", "dev", "unknown", "dev", "lead"]);
    expect(ordered.map((member) => member.memberId)).toEqual(["dev", "lead", "new"]);
    expect(ordered[0]).toBe(room.members[2]);
    expect(room).toEqual(original);
  });
});

describe("desktop sidebar group member tree", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("hides a local Thread only when every live local seat explicitly keeps it out of the sidebar", () => {
    const rooms = [
      makeRoom("room-a", [
        { memberId: "a1", threadId: "t-created", showInSidebar: false },
        { memberId: "a2", threadId: "t-explicit-visible", showInSidebar: true },
        { memberId: "a3", threadId: "t-legacy" },
        { memberId: "a4", threadId: "t-shared", showInSidebar: false },
        { memberId: "a5", threadId: "t-removed", showInSidebar: false, status: "removed" },
        { memberId: "a6", threadId: makeRemoteSessionId("sess-1"), showInSidebar: false },
        {
          memberId: "a7",
          threadId: "t-handoff",
          formerThreadIds: ["t-former"],
          showInSidebar: false,
        },
      ]),
      makeRoom("room-b", [
        { memberId: "b1", threadId: "t-shared", showInSidebar: true },
        { memberId: "b2", threadId: "t-removed", showInSidebar: true },
      ]),
      makeRoom(
        "room-remote",
        [{ memberId: "r1", threadId: "t-remote-owner", showInSidebar: false }],
        { remote: { hostId: "remote-peer:peer-c", displayName: "C" } },
      ),
    ];
    expect(deriveHideableMemberThreadIds(rooms)).toEqual(["t-created", "t-handoff"]);
    expect(deriveHideableMemberThreadIds([])).toEqual([]);
  });

  it("lists direct non-removed members and only allows local Threads to open", () => {
    const room = makeRoom("room-a", [
      { memberId: "m-local", threadId: "t-local", status: "muted" },
      {
        memberId: "m-mixed",
        threadId: makeRemoteSessionId("sess-1"),
        remote: { hostId: "remote-peer:peer-b", displayName: "B" },
      },
      { memberId: "m-removed", threadId: "t-removed", status: "removed" },
    ]);
    expect(
      deriveSidebarGroupMembers(room).map(({ member, openable }) => [member.memberId, openable]),
    ).toEqual([
      ["m-local", true],
      ["m-mixed", false],
    ]);
    const remoteRoom = makeRoom("room-remote", [{ memberId: "r1", threadId: "t-remote-owner" }], {
      remote: { hostId: "remote-peer:peer-c", displayName: "C" },
    });
    expect(deriveSidebarGroupMembers(remoteRoom).map((item) => item.openable)).toEqual([false]);
  });

  it("highlights a shared member Thread only under its source group", () => {
    const rooms = [
      makeRoom("room-a", [{ memberId: "a1", threadId: "t-shared" }]),
      makeRoom("room-b", [
        { memberId: "b1", threadId: "t-shared" },
        { memberId: "b2", threadId: "t-b" },
      ]),
    ];
    expect(deriveActiveMemberRoomId(rooms, "t-shared", "room-b")).toBe("room-b");
    expect(deriveActiveMemberRoomId(rooms, "t-b", "room-a")).toBe("room-b");
    expect(deriveActiveMemberRoomId(rooms, "t-shared", "room-gone")).toBe("room-a");
    expect(deriveActiveMemberRoomId(rooms, "t-unrelated", "room-b")).toBeNull();
    expect(deriveActiveMemberRoomId(rooms, null, null)).toBeNull();
  });

  it("hides the delegated descendants of hidden members and keeps every other Thread visible", () => {
    const room = makeRoom("room-a", [
      { memberId: "a1", threadId: "t-hidden", showInSidebar: false },
      { memberId: "a2", threadId: "t-shown", showInSidebar: true },
      // A hidden member that was itself delegated by a shown member owns its own descendants.
      { memberId: "a3", threadId: "t-nested-hidden", showInSidebar: false },
    ]);
    const sessionList = makeSessionList({
      "t-hidden": null,
      "t-child": "t-hidden",
      "t-grandchild": "t-child",
      "t-shown": null,
      "t-shown-child": "t-shown",
      "t-nested-hidden": "t-shown",
      "t-nested-child": "t-nested-hidden",
      "t-cycle-a": "t-cycle-b",
      "t-cycle-b": "t-cycle-a",
      "t-subagent": "t-hidden",
      "t-remote-child": "t-hidden",
      "t-loose": "t-nobody",
    });
    sessionList.byId["t-subagent" as SessionId]!.origin = "subagent";
    sessionList.byId["t-remote-child" as SessionId]!.projectionValues = {
      threadTreeParent: "t-hidden",
      remoteHost: { hostId: "remote-peer:peer-b" },
    };

    expect(deriveHideableMemberThreadIds([room])).toEqual(["t-hidden", "t-nested-hidden"]);
    expect([...deriveHideableMemberThreadIds([room], sessionList)].sort()).toEqual([
      "t-child",
      "t-grandchild",
      "t-hidden",
      "t-nested-child",
      "t-nested-hidden",
    ]);
  });

  it("highlights the group whose member delegated the active Thread", () => {
    const rooms = [
      makeRoom("room-a", [{ memberId: "a1", threadId: "t-a" }]),
      makeRoom("room-b", [{ memberId: "b1", threadId: "t-b" }]),
      makeRoom("room-c", [{ memberId: "c1", threadId: "t-a" }]),
    ];
    const sessionList = makeSessionList({
      "t-a": null,
      "t-b": null,
      "t-delegated": "t-a",
      "t-grandchild": "t-delegated",
      "t-remote": "t-a",
      "t-subagent": "t-a",
    });
    sessionList.byId["t-remote" as SessionId]!.projectionValues = {
      threadTreeParent: "t-a",
      remoteHost: { hostId: "remote-peer:peer-b" },
    };
    sessionList.byId["t-subagent" as SessionId]!.origin = "subagent";

    // Without a session list only direct members resolve.
    expect(deriveActiveMemberRoomId(rooms, "t-grandchild", null)).toBeNull();
    expect(deriveActiveMemberRoomId(rooms, "t-delegated", "room-b", sessionList)).toBe("room-a");
    expect(deriveActiveMemberRoomId(rooms, "t-grandchild", null, sessionList)).toBe("room-a");
    expect(deriveActiveMemberRoomId(rooms, "t-remote", null, sessionList)).toBeNull();
    expect(deriveActiveMemberRoomId(rooms, "t-subagent", null, sessionList)).toBeNull();
    expect(deriveActiveMemberRoomId(rooms, "t-b", "room-a", sessionList)).toBe("room-b");
    // The group the Thread was opened from wins among the groups sharing its member.
    expect(deriveActiveMemberRoomId(rooms, "t-delegated", "room-c", sessionList)).toBe("room-c");
  });

  it("highlights the source group of a delegated Thread that is also a direct member elsewhere", () => {
    const rooms = [
      makeRoom("room-a", [{ memberId: "a1", threadId: "t-a" }]),
      makeRoom("room-b", [{ memberId: "b1", threadId: "t-delegated" }]),
    ];
    const sessionList = makeSessionList({ "t-a": null, "t-delegated": "t-a" });
    // Opened from room-a's delegated Tree; room-b lists the same Thread as a direct member.
    expect(deriveActiveMemberRoomId(rooms, "t-delegated", "room-a", sessionList)).toBe("room-a");
    // Without a source group the direct seat still wins over the delegating group.
    expect(deriveActiveMemberRoomId(rooms, "t-delegated", null, sessionList)).toBe("room-b");
    expect(deriveActiveMemberRoomId(rooms, "t-delegated", "room-gone", sessionList)).toBe("room-b");
  });

  it("opens a member Thread with its source group as the return target, not the active room", async () => {
    vi.stubGlobal("__DESKTOP_CODEX_ICON_DATA_URL__", "");
    vi.stubGlobal("__DESKTOP_BUILTIN_ROLE_AVATARS__", {});
    const openNativeThread = vi.fn(async () => {});
    const adapter: DesktopSurfacesAdapter = {
      locale: "en-US",
      colorScheme: "light",
      subscribeLocale: () => () => {},
      subscribeColorScheme: () => () => {},
      rpc: vi.fn(async () => ({
        rooms: [
          makeRoom("room-a", [{ memberId: "a1", threadId: "t-a" }]),
          makeRoom("room-b", [{ memberId: "b1", threadId: "t-b" }]),
        ],
      })) as DesktopSurfacesAdapter["rpc"],
      subscribeGroupsChanged: () => () => {},
      listThreads: vi.fn(async () => []),
      subscribeHarnessCatalog: () => () => {},
      getWorkspaceRoots: () => [],
      openNativeThread,
      openRoleDraft: vi.fn(async () => {}),
    };
    const stores = createDesktopStores(adapter, { enablePolling: false });
    try {
      await stores.groupStore.loadRooms();
      stores.groupStore.openRoom("room-a");
      stores.groupStore.jumpToMemberThread("room-b", "t-b");

      expect(openNativeThread).toHaveBeenCalledWith("t-b", {
        roomId: "room-b",
        title: "room-b",
        threadId: "t-b",
      });
      expect(stores.groupStore.store.getSnapshot().activeRoomId).toBe("room-a");
    } finally {
      stores.dispose();
    }
  });

  it("orders nested delegated Threads parent-before-child and keeps active subtrees above the fold", () => {
    const room = makeRoom("room-a", [{ memberId: "designer", threadId: "t-designer" }]);
    const sessionList = makeSessionList({
      "t-designer": null,
      "t-parent-done": "t-designer",
      "t-child-failed": "t-parent-done",
      "t-active-parent": "t-designer",
      "t-active-grandchild": "t-active-parent",
      "t-idle-sibling": "t-designer",
    });
    sessionList.byId["t-parent-done" as SessionId]!.updatedAt = 100;
    sessionList.byId["t-child-failed" as SessionId]!.updatedAt = 200;
    sessionList.byId["t-child-failed" as SessionId]!.projectionValues = {
      threadTreeParent: "t-parent-done",
      threadFailed: true,
    };
    sessionList.byId["t-active-parent" as SessionId]!.updatedAt = 50;
    sessionList.byId["t-active-grandchild" as SessionId]!.updatedAt = 150;
    sessionList.byId["t-idle-sibling" as SessionId]!.updatedAt = 300;

    const statuses = new Map([
      ["t-active-grandchild" as SessionId, { running: true, completed: false }],
    ]) as unknown as SessionStatusSnapshot;

    const derived = deriveRoomDelegatedThreads(room, sessionList, statuses);
    const ordered = orderMemberDelegatedThreads(derived.items, sessionList);

    expect(ordered.items.map((item) => [item.threadId, item.depth])).toEqual([
      ["t-active-parent", 1],
      ["t-active-grandchild", 2],
      ["t-parent-done", 1],
      ["t-child-failed", 2],
      ["t-idle-sibling", 1],
    ]);
    expect(ordered.activeCount).toBe(2);
  });

  function outline(branches: readonly DelegatedThreadBranch[]): string[] {
    return branches.flatMap((branch) => [
      String(branch.item.threadId),
      ...outline(branch.children).map((line) => `  ${line}`),
    ]);
  }

  function delegatedTree(
    parents: Record<string, string | null>,
    slice?: (ids: string[]) => string[],
  ): readonly DelegatedThreadBranch[] {
    const room = makeRoom("room-a", [{ memberId: "designer", threadId: "t-designer" }]);
    const sessionList = makeSessionList({ "t-designer": null, ...parents });
    const statuses = new Map() as unknown as SessionStatusSnapshot;
    const ordered = orderMemberDelegatedThreads(
      deriveRoomDelegatedThreads(room, sessionList, statuses).items,
      sessionList,
    );
    const visibleIds = slice?.(ordered.items.map((item) => String(item.threadId)));
    const visible =
      visibleIds === undefined
        ? ordered.items
        : ordered.items.filter((item) => visibleIds.includes(String(item.threadId)));
    return buildDelegatedBranchTree(visible, sessionList);
  }

  it("nests sibling delegations as separate roots and children under their own parent", () => {
    expect(
      outline(
        delegatedTree({
          "t-zcode": "t-designer",
          "t-deepseek": "t-designer",
          "t-deepseek-child": "t-deepseek",
          "t-grandchild": "t-deepseek-child",
        }),
      ),
    ).toEqual(["t-deepseek", "  t-deepseek-child", "    t-grandchild", "t-zcode"]);
  });

  it("keeps a child whose parent fell out of the truncated slice as a root", () => {
    const parents = { "t-parent": "t-designer", "t-child": "t-parent" };
    const full = outline(delegatedTree(parents));
    expect(full).toEqual(["t-parent", "  t-child"]);
    expect(outline(delegatedTree(parents, () => ["t-child"]))).toEqual(["t-child"]);
  });

  it("keeps every Thread when parents form a cycle or a child precedes its parent", () => {
    const parents = {
      "t-cycle-a": "t-cycle-b",
      "t-cycle-b": "t-cycle-a",
      "t-child": "t-parent",
      "t-parent": "t-designer",
    };
    const sessionList = makeSessionList(parents);
    const items = ["t-cycle-a", "t-cycle-b", "t-child", "t-parent"].map(
      (threadId) => ({ threadId, depth: 1 }) as unknown as GroupDelegatedThreadItem,
    );
    expect(outline(buildDelegatedBranchTree(items, sessionList))).toEqual([
      "t-parent",
      "  t-child",
      "t-cycle-a",
      "  t-cycle-b",
    ]);
  });
});
