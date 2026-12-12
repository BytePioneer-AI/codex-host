import { afterEach, describe, expect, it, vi } from "vitest";
import { hostThreadIdSchema, type GroupRoom } from "@codexhost/shared-contracts";
import { groupsApi } from "../src/client/groups/api.ts";
import { GroupStore } from "../src/client/groups/store.ts";

function makeRoom(overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    roomId: "room-1",
    title: "Demo Squad",
    defaultCwd: "/workspace/demo",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    rosterVersion: 2,
    humanEpoch: 1,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T10:05:00.000Z",
    lastSeq: 3,
    memoryVersion: 0,
    members: [
      {
        memberId: "member-1",
        threadId: "thread-old",
        handle: "worker",
        displayName: "Worker",
        harnessId: "workbuddy",
        status: "active",
        showInSidebar: false,
        joinedAtSeq: 0,
        lastDeliveredSeq: 3,
        lastRosterVersion: 2,
        lastMemoryVersion: 0,
        createdAt: "2026-06-01T10:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

function createStore(): GroupStore {
  return new GroupStore({
    selectGroupPanel: () => {},
    closeGroupPanelIfActive: () => {},
    openNativeThread: () => {},
    isGroupPanelActive: () => true,
    markMemberSessionsRead: () => {},
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("GroupStore handoff state protection", () => {
  it("keeps bounded former seats through a handoff and a return when list refresh fails", async () => {
    vi.spyOn(groupsApi, "list").mockRejectedValue(new Error("offline"));
    const history = Array.from({ length: 32 }, (_, i) => hostThreadIdSchema.parse(`former-${i}`));
    const room = makeRoom();
    const member = room.members[0]!;
    member.formerThreadIds = history;
    const store = createStore();
    store.store.update((draft) => {
      draft.rooms = [room];
      draft.showInSidebar = true;
      draft.listStatus = "ready";
    });
    const seats = store.findMembersByThreadId(member.threadId);
    const former = { formerSeats: [{ roomId: room.roomId, memberId: member.memberId }] };
    const current = { roomId: room.roomId, title: room.title };

    store.handleThreadHandoff(member.threadId, "thread-new", seats);
    await vi.waitFor(() => expect(store.store.getSnapshot().listError).toBe("offline"));
    expect(store.memberPrefixes.getSnapshot().get(member.threadId)).toEqual(former);
    expect(store.memberPrefixes.getSnapshot().get("thread-new")).toEqual(current);
    expect(store.store.getSnapshot().rooms[0]?.members[0]?.formerThreadIds).toEqual([
      ...history.slice(1),
      member.threadId,
    ]);

    store.handleThreadHandoff("thread-new", member.threadId, seats);
    await vi.waitFor(() => expect(store.store.getSnapshot().listError).toBe("offline"));
    expect(store.memberPrefixes.getSnapshot().get(member.threadId)).toEqual(current);
    expect(store.memberPrefixes.getSnapshot().get("thread-new")).toEqual(former);
    expect(store.store.getSnapshot().rooms[0]?.members[0]?.formerThreadIds).toEqual([
      ...history.slice(1),
      "thread-new",
    ]);
  });

  it("prevents pre-handoff in-flight loadRoom and refreshRooms responses from reverting the rebound Thread", async () => {
    const preHandoffRoom = makeRoom();
    const postHandoffRoom = makeRoom({
      rosterVersion: 3,
      updatedAt: "2026-06-01T10:06:00.000Z",
      members: [
        {
          ...preHandoffRoom.members[0]!,
          threadId: "thread-new",
          harnessId: "claude-code",
        },
      ],
    });

    let resolveInitialGet!: (value: {
      room: GroupRoom | null;
      messages: [];
      hasMore: false;
    }) => void;
    let getCalls = 0;
    vi.spyOn(groupsApi, "get").mockImplementation(() => {
      getCalls++;
      if (getCalls === 1) {
        return new Promise((resolve) => {
          resolveInitialGet = resolve;
        });
      }
      return Promise.resolve({ room: postHandoffRoom, messages: [], hasMore: false });
    });

    let resolveInitialList!: (value: { rooms: GroupRoom[] }) => void;
    let listCalls = 0;
    vi.spyOn(groupsApi, "list").mockImplementation(() => {
      listCalls++;
      if (listCalls === 1) {
        return new Promise((resolve) => {
          resolveInitialList = resolve;
        });
      }
      return Promise.resolve({ rooms: [postHandoffRoom] });
    });

    const store = createStore();
    store.store.update((draft) => {
      draft.rooms = [preHandoffRoom];
      draft.listStatus = "ready";
      draft.activeRoomId = preHandoffRoom.roomId;
      draft.returnToGroupRoomId = preHandoffRoom.roomId;
      draft.returnToGroupThreadId = "thread-old";
    });

    // Start in-flight loadRoom and refreshRooms BEFORE handoff completes.
    const staleRoomLoad = store.loadRoom(preHandoffRoom.roomId);
    const staleListRefresh = store.refreshRooms();

    // Handoff completes locally and bumps rosterVersion + epochs.
    store.handleThreadHandoff(
      "thread-old",
      "thread-new",
      [
        {
          roomId: preHandoffRoom.roomId,
          roomTitle: preHandoffRoom.title,
          memberId: "member-1",
          displayName: "Worker",
        },
      ],
      "claude-code",
    );

    expect(store.store.getSnapshot().rooms[0]?.members[0]?.threadId).toBe("thread-new");
    expect(store.store.getSnapshot().rooms[0]?.rosterVersion).toBe(3);
    expect(store.store.getSnapshot().returnToGroupThreadId).toBe("thread-new");

    // Now the stale pre-handoff responses arrive out of order.
    resolveInitialGet({ room: preHandoffRoom, messages: [], hasMore: false });
    resolveInitialList({ rooms: [preHandoffRoom] });
    await Promise.all([staleRoomLoad, staleListRefresh]);
    await new Promise((resolve) => setTimeout(resolve, 20));

    // Member binding must NEVER have reverted to thread-old, and follow-up refreshes settled cleanly.
    expect(store.store.getSnapshot().rooms[0]?.members[0]?.threadId).toBe("thread-new");
    expect(store.store.getSnapshot().rooms[0]?.members[0]?.harnessId).toBe("claude-code");
    expect(getCalls).toBeGreaterThanOrEqual(2);
    expect(listCalls).toBeGreaterThanOrEqual(2);
  });

  it("distinguishes loading/error list states from confirmed empty group memberships", () => {
    const store = createStore();
    expect(store.getGroupBindingsState("thread-old")).toEqual({ status: "loading" });

    store.store.update((draft) => {
      draft.listStatus = "error";
      draft.listError = "network offline";
    });
    expect(store.getGroupBindingsState("thread-old")).toEqual({
      status: "error",
      message: "network offline",
    });

    store.store.update((draft) => {
      draft.listStatus = "ready";
      draft.listError = null;
      draft.rooms = [makeRoom()];
    });
    expect(store.getGroupBindingsState("thread-old")).toEqual({
      status: "ready",
      bindings: [
        {
          roomId: "room-1",
          roomTitle: "Demo Squad",
          memberId: "member-1",
          displayName: "Worker",
        },
      ],
    });
    expect(store.getGroupBindingsState("thread-unrelated")).toEqual({
      status: "ready",
      bindings: [],
    });
  });

  it("preserves failedHostIds alongside newer rebound seats when stale list responses finish after handoff", async () => {
    const preHandoffRoom = makeRoom();
    const postHandoffRoom = makeRoom({
      rosterVersion: 3,
      updatedAt: "2026-06-01T10:06:00.000Z",
      members: [
        {
          ...preHandoffRoom.members[0]!,
          threadId: "thread-new",
          harnessId: "claude-code",
        },
      ],
    });

    let resolveStaleList!: (value: { rooms: GroupRoom[]; failedHostIds?: string[] }) => void;
    let resolveFollowUpList!: (value: { rooms: GroupRoom[]; failedHostIds?: string[] }) => void;
    let listCalls = 0;
    vi.spyOn(groupsApi, "list").mockImplementation(() => {
      listCalls++;
      if (listCalls === 1) {
        return new Promise((resolve) => {
          resolveStaleList = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveFollowUpList = resolve;
      });
    });

    const store = createStore();
    store.store.update((draft) => {
      draft.rooms = [preHandoffRoom];
      draft.listStatus = "ready";
    });

    const staleListRefresh = store.refreshRooms();
    store.handleThreadHandoff(
      "thread-old",
      "thread-new",
      [
        {
          roomId: preHandoffRoom.roomId,
          roomTitle: preHandoffRoom.title,
          memberId: "member-1",
          displayName: "Worker",
        },
      ],
      "claude-code",
    );

    // Stale list response arrives with failedHostIds: replaceRoomsPreservingNewer must keep the
    // rebound seat AND propagate failedHostIds to both store and sidebarStatus.
    resolveStaleList({ rooms: [preHandoffRoom], failedHostIds: ["remote-1"] });
    await staleListRefresh;

    expect(store.store.getSnapshot().rooms[0]?.members[0]?.threadId).toBe("thread-new");
    expect(store.store.getSnapshot().failedHostIds).toEqual(["remote-1"]);
    expect(store.sidebarStatus.getSnapshot().failedHostIds).toEqual(["remote-1"]);

    // Follow-up refresh settles cleanly once remote-1 recovers.
    await vi.waitFor(() => expect(listCalls).toBe(2));
    resolveFollowUpList({ rooms: [postHandoffRoom], failedHostIds: [] });
    await vi.waitFor(() => expect(store.store.getSnapshot().failedHostIds).toEqual([]));
    expect(store.store.getSnapshot().rooms[0]?.members[0]?.threadId).toBe("thread-new");
    expect(store.sidebarStatus.getSnapshot().failedHostIds).toEqual([]);
  });

  it("reports isViewingRoom only when the group panel is active for the displayed room", () => {
    let panelActive = true;
    const store = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => panelActive,
      markMemberSessionsRead: () => {},
    });
    store.store.update((draft) => {
      draft.rooms = [makeRoom({ roomId: "room-1" }), makeRoom({ roomId: "room-2" })];
      draft.listStatus = "ready";
    });
    expect(store.isViewingRoom("room-1")).toBe(true);
    expect(store.isViewingRoom("room-2")).toBe(false);

    store.store.update((draft) => {
      draft.activeRoomId = "room-2";
    });
    expect(store.isViewingRoom("room-1")).toBe(false);
    expect(store.isViewingRoom("room-2")).toBe(true);

    panelActive = false;
    expect(store.isViewingRoom("room-2")).toBe(false);
  });

  it("evaluates isViewingRoom against incoming sorted rooms during replaceRooms when activeRoomId is null", async () => {
    const roomAInitial = makeRoom({
      roomId: "room-a",
      lastSeq: 1,
      updatedAt: "2026-06-01T10:05:00.000Z",
    });
    const roomBInitial = makeRoom({
      roomId: "room-b",
      lastSeq: 1,
      updatedAt: "2026-06-01T10:00:00.000Z",
    });
    const roomANext = makeRoom({
      roomId: "room-a",
      lastSeq: 2,
      updatedAt: "2026-06-01T10:06:00.000Z",
    });
    const roomBNext = makeRoom({
      roomId: "room-b",
      lastSeq: 3,
      updatedAt: "2026-06-01T10:07:00.000Z",
    });
    vi.spyOn(groupsApi, "list").mockResolvedValueOnce({ rooms: [roomANext, roomBNext] });

    const store = new GroupStore({
      selectGroupPanel: () => {},
      closeGroupPanelIfActive: () => {},
      openNativeThread: () => {},
      isGroupPanelActive: () => true,
      markMemberSessionsRead: () => {},
    });
    store.store.update((draft) => {
      draft.rooms = [roomAInitial, roomBInitial];
      draft.listStatus = "ready";
      draft.activeRoomId = null;
      draft.lastReadSeqByRoom = { "room-a": 1, "room-b": 1 };
    });

    await store.refreshRooms();

    const snap = store.store.getSnapshot();
    expect(snap.rooms.map((room) => room.roomId)).toEqual(["room-b", "room-a"]);
    // room-b became the displayed first room, so its unread is cleared; room-a moved to second and stays unread.
    expect(snap.lastReadSeqByRoom).toEqual({ "room-a": 1, "room-b": 3 });
  });
});
