import { afterEach, describe, expect, it, vi } from "vitest";
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import { groupsApi } from "../src/client/groups/api.ts";
import { effectiveActiveRoomId, GroupStore } from "../src/client/groups/store.ts";

function makeRoom(roomId: string, overrides: Partial<GroupRoom> = {}): GroupRoom {
  return {
    roomId,
    title: `Room ${roomId}`,
    defaultCwd: "/workspace/demo",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 5,
    rosterVersion: 1,
    humanEpoch: 1,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-06-01T10:00:00.000Z",
    updatedAt: "2026-06-01T10:05:00.000Z",
    lastSeq: 1,
    memoryVersion: 0,
    members: [
      {
        memberId: "member-1",
        threadId: `thread-${roomId}`,
        handle: "worker",
        displayName: "Worker",
        harnessId: "codex",
        status: "active",
        showInSidebar: false,
        joinedAtSeq: 0,
        lastDeliveredSeq: 1,
        lastRosterVersion: 1,
        lastMemoryVersion: 0,
        createdAt: "2026-06-01T10:00:00.000Z",
      },
    ],
    ...overrides,
  };
}

function makeMessage(roomId: string, seq: number, content: string): GroupMessage {
  return {
    messageId: `${roomId}-msg-${seq}`,
    roomId,
    seq,
    senderType: seq % 2 === 1 ? "user" : "agent",
    senderName: seq % 2 === 1 ? "You" : "Worker",
    ...(seq % 2 === 0 ? { senderMemberId: "member-1", senderThreadId: `thread-${roomId}` } : {}),
    content,
    createdAt: `2026-06-01T10:05:0${seq}.000Z`,
  };
}

function createStore(isPanelActive: () => boolean = () => true): GroupStore {
  return new GroupStore({
    selectGroupPanel: () => {},
    closeGroupPanelIfActive: () => {},
    openNativeThread: () => {},
    isGroupPanelActive: isPanelActive,
    markMemberSessionsRead: () => {},
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("GroupStore active room sync, reconnect catch-up, and multi-inflight loading", () => {
  it("loads messages and settles activeRoomId on groups/changed when activeRoomId starts null after refresh", async () => {
    vi.useFakeTimers();
    const initialRoom = makeRoom("room-1", { lastSeq: 1 });
    const updatedRoom = makeRoom("room-1", { lastSeq: 2, updatedAt: "2026-06-01T10:06:00.000Z" });
    const replyMsg = makeMessage("room-1", 2, "Finished implementing.");

    vi.spyOn(groupsApi, "list").mockResolvedValue({ rooms: [updatedRoom] });
    const getSpy = vi.spyOn(groupsApi, "get").mockResolvedValue({
      room: updatedRoom,
      messages: [makeMessage("room-1", 1, "Please help"), replyMsg],
      hasMore: false,
    });

    const store = createStore(() => true);
    store.store.update((draft) => {
      draft.rooms = [initialRoom];
      draft.listStatus = "ready";
      draft.activeRoomId = null;
      draft.messagesByRoom = { "room-1": [makeMessage("room-1", 1, "Please help")] };
    });

    expect(effectiveActiveRoomId(store.store.getSnapshot())).toBe("room-1");

    store.handleGroupsChanged("room-1");
    await vi.advanceTimersByTimeAsync(60);

    const snap = store.store.getSnapshot();
    expect(getSpy).toHaveBeenCalledWith(expect.objectContaining({ roomId: "room-1" }));
    expect(snap.activeRoomId).toBe("room-1");
    expect(snap.messagesByRoom["room-1"]?.map((m) => m.seq)).toEqual([1, 2]);
    expect(snap.messagesByRoom["room-1"]?.[1]?.content).toBe("Finished implementing.");
    store.dispose();
  });

  it("records roomError instead of swallowing failures when activeRoomId is null", async () => {
    const room = makeRoom("room-1", { lastSeq: 2 });
    vi.spyOn(groupsApi, "get").mockRejectedValueOnce(new Error("rpc failed"));

    const store = createStore(() => true);
    store.store.update((draft) => {
      draft.rooms = [room];
      draft.listStatus = "ready";
      draft.activeRoomId = null;
    });

    await expect(store.loadRoom("room-1")).rejects.toThrow("rpc failed");

    const snap = store.store.getSnapshot();
    expect(snap.roomError).toBe("rpc failed");
    expect(snap.loadingRoomIds).toEqual([]);
    store.dispose();
  });

  it("catches up missed messages when refreshRooms reports a higher lastSeq and never loops on failure", async () => {
    const roomAt5 = makeRoom("room-1", { lastSeq: 5 });
    const roomAt6 = makeRoom("room-1", { lastSeq: 6, updatedAt: "2026-06-01T10:07:00.000Z" });
    let listRoom = roomAt5;
    vi.spyOn(groupsApi, "list").mockImplementation(async () => ({ rooms: [listRoom] }));

    let getAttempts = 0;
    let shouldFail = true;
    vi.spyOn(groupsApi, "get").mockImplementation(async () => {
      getAttempts += 1;
      if (shouldFail) throw new Error("temporary network error");
      return {
        room: listRoom,
        messages: [makeMessage("room-1", listRoom.lastSeq, `Message ${listRoom.lastSeq}`)],
        hasMore: false,
      };
    });

    const store = createStore(() => true);
    store.store.update((draft) => {
      draft.rooms = [makeRoom("room-1", { lastSeq: 3 })];
      draft.listStatus = "ready";
      draft.activeRoomId = null;
      draft.messagesByRoom = { "room-1": [makeMessage("room-1", 3, "Old message")] };
    });

    // First refresh sees lastSeq 5 > cached 3, settles activeRoomId, and attempts loadRoom once.
    await store.refreshRooms();
    await vi.waitFor(() => expect(getAttempts).toBe(1));
    expect(store.store.getSnapshot().activeRoomId).toBe("room-1");
    expect(store.store.getSnapshot().roomError).toBe("temporary network error");

    // Repeated refreshRooms at the same lastSeq=5 must NOT retry in a loop.
    await store.refreshRooms();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(getAttempts).toBe(1);

    // Explicit reconnect clears the failed marker and retries once even at the same lastSeq=5.
    store.handleReconnect();
    await vi.waitFor(() => expect(getAttempts).toBe(2));
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(getAttempts).toBe(2);

    // Advancing lastSeq to 6 retries automatically and catches up once the backend recovers.
    shouldFail = false;
    listRoom = roomAt6;
    await store.refreshRooms();
    await vi.waitFor(() =>
      expect(store.store.getSnapshot().messagesByRoom["room-1"]?.at(-1)?.seq).toBe(6),
    );
    expect(getAttempts).toBe(3);
    expect(store.store.getSnapshot().roomError).toBeNull();
    store.dispose();
  });

  it("keeps cold room in loadingRoomIds across B -> C -> B inflight switches without dropping to empty state", async () => {
    const roomB = makeRoom("room-b", { lastSeq: 2 });
    const roomC = makeRoom("room-c", { lastSeq: 1 });
    const resolvers = new Map<
      string,
      (value: { room: GroupRoom; messages: GroupMessage[]; hasMore: boolean }) => void
    >();

    const getSpy = vi.spyOn(groupsApi, "get").mockImplementation(
      ({ roomId }) =>
        new Promise((resolve) => {
          resolvers.set(roomId, resolve);
        }),
    );

    const store = createStore(() => true);
    store.store.update((draft) => {
      draft.rooms = [roomB, roomC];
      draft.listStatus = "ready";
    });

    // Open cold room B, switch to cold room C before B finishes, then return to B.
    store.openRoom("room-b");
    expect(store.store.getSnapshot().loadingRoomIds).toEqual(["room-b"]);

    store.openRoom("room-c");
    expect(store.store.getSnapshot().loadingRoomIds).toEqual(["room-b", "room-c"]);

    store.openRoom("room-b");
    expect(store.store.getSnapshot().activeRoomId).toBe("room-b");
    expect(store.store.getSnapshot().loadingRoomIds).toContain("room-b");
    expect(store.store.getSnapshot().loadingRoomIds).toContain("room-c");
    // Reusing inflight request for room-b does not issue a duplicate RPC immediately.
    expect(getSpy).toHaveBeenCalledTimes(2);

    // Room C settles first; room B must remain in loadingRoomIds until its own response arrives.
    resolvers.get("room-c")?.({
      room: roomC,
      messages: [makeMessage("room-c", 1, "Hello C")],
      hasMore: false,
    });
    await vi.waitFor(() => expect(store.store.getSnapshot().loadingRoomIds).toEqual(["room-b"]));
    expect(store.store.getSnapshot().messagesByRoom["room-b"]).toBeUndefined();

    // Room B settles and populates its timeline cleanly.
    resolvers.get("room-b")?.({
      room: roomB,
      messages: [makeMessage("room-b", 1, "Hi B"), makeMessage("room-b", 2, "Reply B")],
      hasMore: false,
    });
    await vi.waitFor(() => expect(store.store.getSnapshot().loadingRoomIds).toEqual([]));
    expect(store.store.getSnapshot().messagesByRoom["room-b"]?.map((m) => m.seq)).toEqual([1, 2]);
    store.dispose();
  });

  it("settles activeRoomId and loads missing messages when handleGroupPanelActive(true) runs with activeRoomId=null", async () => {
    const room = makeRoom("room-1", { lastSeq: 2 });
    const getSpy = vi.spyOn(groupsApi, "get").mockResolvedValue({
      room,
      messages: [makeMessage("room-1", 1, "Q"), makeMessage("room-1", 2, "A")],
      hasMore: false,
    });

    let panelActive = false;
    const store = createStore(() => panelActive);
    store.store.update((draft) => {
      draft.rooms = [room];
      draft.listStatus = "ready";
      draft.activeRoomId = null;
    });

    panelActive = true;
    store.handleGroupPanelActive(true);

    expect(store.store.getSnapshot().activeRoomId).toBe("room-1");
    await vi.waitFor(() =>
      expect(store.store.getSnapshot().messagesByRoom["room-1"]?.map((m) => m.seq)).toEqual([1, 2]),
    );
    expect(getSpy).toHaveBeenCalledTimes(1);
    store.dispose();
  });
});
