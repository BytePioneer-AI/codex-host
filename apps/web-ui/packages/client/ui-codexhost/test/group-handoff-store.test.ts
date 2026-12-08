import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupRoom } from "@codexhost/shared-contracts";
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

  it("tracks memberContextPercentsByRoom from groups/get, clears rebound members on handoff, and cleans up on delete", async () => {
    const room = makeRoom();
    let resolveStaleGet!: (value: {
      room: GroupRoom | null;
      messages: [];
      hasMore: false;
      memberContextPercents?: Record<string, number>;
    }) => void;
    let resolveRefetchedGet!: (value: {
      room: GroupRoom | null;
      messages: [];
      hasMore: false;
      memberContextPercents?: Record<string, number>;
    }) => void;
    let getCount = 0;
    vi.spyOn(groupsApi, "get").mockImplementation(() => {
      getCount += 1;
      if (getCount === 1) {
        return Promise.resolve({
          room,
          messages: [],
          hasMore: false,
          memberContextPercents: { "member-1": 68 },
        });
      }
      if (getCount === 2) {
        return new Promise((resolve) => {
          resolveStaleGet = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveRefetchedGet = resolve;
      });
    });
    vi.spyOn(groupsApi, "list").mockResolvedValue({ rooms: [room] });
    vi.spyOn(groupsApi, "delete").mockResolvedValue({ deleted: true });

    const store = createStore();
    store.store.update((draft) => {
      draft.rooms = [room];
      draft.listStatus = "ready";
      draft.activeRoomId = room.roomId;
    });

    await store.loadRoom(room.roomId);
    expect(store.store.getSnapshot().memberContextPercentsByRoom[room.roomId]).toEqual({
      "member-1": 68,
    });

    // In-flight loadRoom started before handoff must not restore the stale 68% after handoff.
    const inFlightBeforeHandoff = store.loadRoom(room.roomId);
    store.handleThreadHandoff("thread-old", "thread-new", [
      {
        roomId: room.roomId,
        roomTitle: room.title,
        memberId: "member-1",
        displayName: "Worker",
      },
    ]);
    expect(store.store.getSnapshot().memberContextPercentsByRoom[room.roomId]).toBeUndefined();

    resolveStaleGet({
      room,
      messages: [],
      hasMore: false,
      memberContextPercents: { "member-1": 68 },
    });
    await inFlightBeforeHandoff;
    // Before the follow-up refetch resolves, stale response itself must not restore 68%.
    expect(getCount).toBe(3);
    expect(store.store.getSnapshot().memberContextPercentsByRoom[room.roomId]).toBeUndefined();

    resolveRefetchedGet({
      room: makeRoom({
        rosterVersion: 3,
        members: [{ ...room.members[0]!, threadId: "thread-new" }],
      }),
      messages: [],
      hasMore: false,
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.store.getSnapshot().memberContextPercentsByRoom[room.roomId]).toBeUndefined();

    // Deleting the room cleans up any stored context percentages too.
    store.store.update((draft) => {
      draft.memberContextPercentsByRoom = {
        ...draft.memberContextPercentsByRoom,
        [room.roomId]: { "member-1": 74 },
      };
    });
    await store.deleteRoom(room.roomId);
    expect(store.store.getSnapshot().memberContextPercentsByRoom[room.roomId]).toBeUndefined();
  });

  it("guards loadOlderMessages and rebindMember against stale memberContextPercents races and refreshes on panel return or fallback active room", async () => {
    const room = makeRoom({ lastSeq: 20 });
    const msg20 = {
      roomId: room.roomId,
      seq: 20,
      messageId: "m-20",
      senderType: "user" as const,
      content: "latest",
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: "2026-06-01T10:05:00.000Z",
    };
    const msg10 = { ...msg20, seq: 10, messageId: "m-10", content: "older" };

    let resolveOlderGet!: (value: {
      room: GroupRoom | null;
      messages: [typeof msg10];
      hasMore: false;
      memberContextPercents?: Record<string, number>;
    }) => void;
    let resolveInFlightRoomGet!: (value: {
      room: GroupRoom | null;
      messages: [typeof msg20];
      hasMore: true;
      memberContextPercents?: Record<string, number>;
    }) => void;
    let getMode: "older" | "inFlight" | "fresh" = "older";
    let getCalls = 0;

    let nextRosterVersion = 2;
    let latestReboundRoom = room;
    vi.spyOn(groupsApi, "get").mockImplementation(() => {
      getCalls += 1;
      if (getMode === "older") {
        return new Promise((resolve) => {
          resolveOlderGet = resolve;
        });
      }
      if (getMode === "inFlight") {
        return new Promise((resolve) => {
          resolveInFlightRoomGet = resolve;
        });
      }
      return Promise.resolve({
        room: latestReboundRoom,
        messages: [msg20],
        hasMore: false,
        memberContextPercents: { "member-1": 65 },
      });
    });
    vi.spyOn(groupsApi, "list").mockResolvedValue({ rooms: [room] });
    vi.spyOn(groupsApi, "rebindMember").mockImplementation(async (params) => {
      nextRosterVersion += 1;
      const updatedMember = { ...room.members[0]!, threadId: params.threadId };
      latestReboundRoom = makeRoom({
        rosterVersion: nextRosterVersion,
        lastSeq: 20,
        members: [updatedMember],
      });
      return {
        room: latestReboundRoom,
        member: updatedMember,
        previousThreadId: "thread-old",
        awakened: false,
      };
    });

    const store = createStore();
    store.store.update((draft) => {
      draft.rooms = [room];
      draft.listStatus = "ready";
      draft.activeRoomId = null; // Fallback active room is rooms[0]
      draft.messagesByRoom = { [room.roomId]: [msg20] };
      draft.hasMoreByRoom = { [room.roomId]: true };
      draft.memberContextPercentsByRoom = { [room.roomId]: { "member-1": 71 } };
    });

    // 1. loadOlderMessages started before rebindMember must not re-apply stale 71% after rebind.
    const olderPromise = store.loadOlderMessages(room.roomId);
    await store.rebindMember({
      roomId: room.roomId,
      memberId: "member-1",
      threadId: "thread-rebound",
    });
    expect(store.store.getSnapshot().memberContextPercentsByRoom[room.roomId]).toBeUndefined();

    resolveOlderGet({
      room,
      messages: [msg10],
      hasMore: false,
      memberContextPercents: { "member-1": 71 },
    });
    await olderPromise;
    expect(store.store.getSnapshot().memberContextPercentsByRoom[room.roomId]).toBeUndefined();

    // 2. rebindMember bumps roomEpoch so an in-flight loadRoom started before rebind cannot overwrite cleared percents.
    getMode = "inFlight";
    const inFlightBeforeRebind = store.loadRoom(room.roomId);
    await store.rebindMember({
      roomId: room.roomId,
      memberId: "member-1",
      threadId: "thread-rebound-2",
    });
    getMode = "fresh";
    resolveInFlightRoomGet({
      room,
      messages: [msg20],
      hasMore: true,
      memberContextPercents: { "member-1": 82 },
    });
    await inFlightBeforeRebind;
    await new Promise((resolve) => setTimeout(resolve, 20));
    // The follow-up stale reload runs with getMode="fresh", updating to 65% on thread-rebound-2 (never stale 82%).
    expect(store.store.getSnapshot().rooms[0]?.members[0]?.threadId).toBe("thread-rebound-2");
    expect(store.store.getSnapshot().memberContextPercentsByRoom[room.roomId]).toEqual({
      "member-1": 65,
    });

    // 3. handleGroupsChanged and handleGroupPanelActive(true) refresh fallback rooms[0] even when activeRoomId === null and cachedLastSeq >= room.lastSeq.
    vi.useFakeTimers();
    try {
      const callsBeforeChanged = getCalls;
      store.handleGroupsChanged(room.roomId);
      await vi.advanceTimersByTimeAsync(60);
      expect(getCalls).toBe(callsBeforeChanged + 1);

      const callsBeforeReturn = getCalls;
      await vi.advanceTimersByTimeAsync(2_000);
      store.handleGroupPanelActive(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(getCalls).toBe(callsBeforeReturn + 1);
    } finally {
      vi.useRealTimers();
      store.dispose();
    }
  });

  it("clears stale memberContextPercentsByRoom when Host-initiated auto-handoff rebinds a member threadId via refreshRooms/loadRoom", async () => {
    const preRoom = makeRoom();
    const reboundRoom = makeRoom({
      rosterVersion: 3,
      lastSeq: 5,
      updatedAt: "2026-06-01T10:08:00.000Z",
      members: [{ ...preRoom.members[0]!, threadId: "thread-auto-new" }],
    });
    vi.spyOn(groupsApi, "list").mockResolvedValue({ rooms: [reboundRoom] });
    vi.spyOn(groupsApi, "get").mockResolvedValue({
      room: reboundRoom,
      messages: [],
      hasMore: false,
    });

    const store = createStore();
    store.store.update((draft) => {
      draft.rooms = [preRoom];
      draft.listStatus = "ready";
      draft.activeRoomId = preRoom.roomId;
      draft.memberContextPercentsByRoom = { [preRoom.roomId]: { "member-1": 64 } };
    });

    await store.refreshRooms();
    expect(store.store.getSnapshot().rooms[0]?.members[0]?.threadId).toBe("thread-auto-new");
    expect(store.store.getSnapshot().memberContextPercentsByRoom[preRoom.roomId]).toBeUndefined();

    // Even if percents were transiently populated, a subsequent groups/get without memberContextPercents clears them.
    store.store.update((draft) => {
      draft.memberContextPercentsByRoom = { [preRoom.roomId]: { "member-1": 64 } };
    });
    await store.loadRoom(preRoom.roomId);
    expect(store.store.getSnapshot().memberContextPercentsByRoom[preRoom.roomId]).toBeUndefined();
    store.dispose();
  });

  it("clears stale memberContextPercentsByRoom when loadOlderMessages returns without memberContextPercents", async () => {
    const room = makeRoom({ lastSeq: 20 });
    const msg20 = {
      roomId: room.roomId,
      seq: 20,
      messageId: "m-20",
      senderType: "user" as const,
      content: "latest",
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: "2026-06-01T10:05:00.000Z",
    };
    const msg10 = { ...msg20, seq: 10, messageId: "m-10", content: "older" };

    vi.spyOn(groupsApi, "get").mockResolvedValueOnce({
      room,
      messages: [msg10],
      hasMore: false,
    });

    const store = createStore();
    store.store.update((draft) => {
      draft.rooms = [room];
      draft.listStatus = "ready";
      draft.activeRoomId = room.roomId;
      draft.messagesByRoom = { [room.roomId]: [msg20] };
      draft.hasMoreByRoom = { [room.roomId]: true };
      draft.memberContextPercentsByRoom = { [room.roomId]: { "member-1": 67 } };
    });

    await store.loadOlderMessages(room.roomId);
    expect(store.store.getSnapshot().memberContextPercentsByRoom[room.roomId]).toBeUndefined();
    store.dispose();
  });

  it("invalidates in-flight groups/list when groups/get observes a rebound seat and rejects deleted-room writebacks", async () => {
    const staleRoom = makeRoom({ rosterVersion: 2, lastSeq: 10 });
    const reboundRoom = makeRoom({
      rosterVersion: 3,
      lastSeq: 10,
      members: [{ ...staleRoom.members[0]!, threadId: "thread-b" }],
    });

    let resolveStaleList!: (value: { rooms: GroupRoom[] }) => void;
    let listCallCount = 0;
    vi.spyOn(groupsApi, "list").mockImplementation(() => {
      listCallCount += 1;
      if (listCallCount === 1) {
        return new Promise((resolve) => {
          resolveStaleList = resolve;
        });
      }
      return Promise.resolve({ rooms: [reboundRoom] });
    });

    let resolveInFlightGet!: (value: {
      room: GroupRoom | null;
      messages: [];
      hasMore: false;
      memberContextPercents?: Record<string, number>;
    }) => void;
    let getMode: "rebound" | "gated" = "rebound";
    let getCallCount = 0;
    vi.spyOn(groupsApi, "get").mockImplementation(() => {
      getCallCount += 1;
      if (getMode === "rebound") {
        return Promise.resolve({
          room: reboundRoom,
          messages: [],
          hasMore: false,
          memberContextPercents: { "member-1": 65 },
        });
      }
      return new Promise((resolve) => {
        resolveInFlightGet = resolve;
      });
    });
    vi.spyOn(groupsApi, "delete").mockResolvedValue({ deleted: true });

    const store = createStore();
    store.store.update((draft) => {
      draft.rooms = [staleRoom];
      draft.listStatus = "ready";
      draft.activeRoomId = staleRoom.roomId;
    });

    // 1. In-flight groups/list started before groups/get discovered the rebound seat.
    const inFlightList = store.refreshRooms();
    await store.loadRoom(staleRoom.roomId);
    expect(store.store.getSnapshot().rooms[0]?.members[0]?.threadId).toBe("thread-b");
    expect(store.store.getSnapshot().memberContextPercentsByRoom[staleRoom.roomId]).toEqual({
      "member-1": 65,
    });

    resolveStaleList({ rooms: [staleRoom] });
    await inFlightList;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.store.getSnapshot().rooms[0]?.members[0]?.threadId).toBe("thread-b");
    expect(store.store.getSnapshot().memberContextPercentsByRoom[staleRoom.roomId]).toEqual({
      "member-1": 65,
    });

    // 2. Deleting a room rejects in-flight groups/get writeback and suppresses stale refetch scheduling.
    getMode = "gated";
    const inFlightGetBeforeDelete = store.loadRoom(staleRoom.roomId);
    // Mark roomStale via a second non-reuse loadRoom call while inFlightGetBeforeDelete is pending.
    void store.loadRoom(staleRoom.roomId);
    const callsAtDelete = getCallCount;
    await store.deleteRoom(staleRoom.roomId);
    resolveInFlightGet({
      room: reboundRoom,
      messages: [],
      hasMore: false,
      memberContextPercents: { "member-1": 68 },
    });
    await inFlightGetBeforeDelete;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(getCallCount).toBe(callsAtDelete);
    expect(store.store.getSnapshot().rooms).toEqual([]);
    expect(store.store.getSnapshot().memberContextPercentsByRoom[staleRoom.roomId]).toBeUndefined();
    store.dispose();
  });
});
