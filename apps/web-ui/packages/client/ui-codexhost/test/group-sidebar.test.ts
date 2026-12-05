import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GroupRoom } from "@codexhost/shared-contracts";
import { SessionId } from "@deepseek-ai/dsh-session/types";
import {
  canAccessGroupSharedMemory,
  canConfigureGroupSharedMemoryMaxBytes,
  canToggleMemberSidebarVisibility,
  createRoomMemoryMaxBytesCoordinator,
  deriveSidebarGroupRooms,
  groupMemoryMaxBytesToKb,
  isGroupMemberVisibleInSidebar,
  parseGroupMaxAgentHopsInput,
  parseGroupMemoryMaxKbInput,
} from "../src/client/groups/derive.ts";
import {
  resolveSessionGroupPrefixRoom,
  SessionGroupPrefix,
} from "../src/client/groups/SessionGroupPrefix.tsx";
import { GroupStore, mergeRoomSnapshot } from "../src/client/groups/store.ts";

function makeRoom(
  roomId: string,
  title: string,
  members: ReadonlyArray<{
    readonly memberId: string;
    readonly threadId: string;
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
      displayName: member.memberId,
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

function makeGroupStore(rooms: readonly GroupRoom[], showInSidebar = true): GroupStore {
  const groupStore = new GroupStore({
    selectGroupPanel: () => {},
    closeGroupPanelIfActive: () => {},
    openNativeThread: () => {},
    isGroupPanelActive: () => false,
    markMemberSessionsRead: () => {},
  });
  groupStore.store.update((draft) => {
    draft.rooms = [...rooms];
    draft.showInSidebar = showInSidebar;
    draft.listStatus = "ready";
  });
  return groupStore;
}

describe("SessionGroupPrefix", () => {
  it("renders data-group-room-id matching each room and distinguishes same-title groups", () => {
    const roomA = makeRoom("room-alpha", "Design Sync", [
      { memberId: "m-a1", threadId: "thread-a1" },
    ]);
    const roomB = makeRoom("room-beta", "Design Sync", [
      { memberId: "m-b1", threadId: "thread-b1" },
    ]);
    const store = makeGroupStore([roomA, roomB], true);

    const htmlA = renderToStaticMarkup(
      createElement(SessionGroupPrefix, {
        sessionId: SessionId("thread-a1"),
        groupStore: store,
      }),
    );
    const htmlB = renderToStaticMarkup(
      createElement(SessionGroupPrefix, {
        sessionId: SessionId("thread-b1"),
        groupStore: store,
      }),
    );

    expect(htmlA).toContain('data-group-prefix=""');
    expect(htmlA).toContain('data-group-room-id="room-alpha"');
    expect(htmlA).toContain('title="Design Sync"');
    expect(htmlB).toContain('data-group-prefix=""');
    expect(htmlB).toContain('data-group-room-id="room-beta"');
    expect(htmlB).toContain('title="Design Sync"');
  });

  it("omits prefix for removed members, hidden sidebar setting, empty titles, and standalone threads", () => {
    const roomWithRemoved = makeRoom("room-1", "Shared Name", [
      { memberId: "m-removed", threadId: "thread-1", status: "removed" },
    ]);
    const roomActive = makeRoom("room-2", "Shared Name", [
      { memberId: "m-active", threadId: "thread-1", status: "active" },
    ]);
    const emptyTitleRoom = makeRoom("room-empty", "", [
      { memberId: "m-empty", threadId: "thread-empty" },
    ]);

    expect(
      resolveSessionGroupPrefixRoom([roomWithRemoved, roomActive], SessionId("thread-1"), true)
        ?.roomId,
    ).toBe("room-2");
    expect(
      resolveSessionGroupPrefixRoom([roomWithRemoved], SessionId("thread-1"), true),
    ).toBeNull();
    expect(resolveSessionGroupPrefixRoom([roomActive], SessionId("thread-1"), false)).toBeNull();

    const hiddenStore = makeGroupStore([roomActive], false);
    expect(
      renderToStaticMarkup(
        createElement(SessionGroupPrefix, {
          sessionId: SessionId("thread-1"),
          groupStore: hiddenStore,
        }),
      ),
    ).toBe("");

    const emptyTitleStore = makeGroupStore([emptyTitleRoom], true);
    expect(
      renderToStaticMarkup(
        createElement(SessionGroupPrefix, {
          sessionId: SessionId("thread-empty"),
          groupStore: emptyTitleStore,
        }),
      ),
    ).toBe("");

    const visibleStore = makeGroupStore([roomActive], true);
    expect(
      renderToStaticMarkup(
        createElement(SessionGroupPrefix, {
          sessionId: SessionId("standalone-thread"),
          groupStore: visibleStore,
        }),
      ),
    ).toBe("");
  });
});

describe("deriveSidebarGroupRooms", () => {
  it("keeps legacy members without showInSidebar visible and hides only explicit showInSidebar: false", () => {
    expect(isGroupMemberVisibleInSidebar({})).toBe(true);
    expect(isGroupMemberVisibleInSidebar({ showInSidebar: true })).toBe(true);
    expect(isGroupMemberVisibleInSidebar({ showInSidebar: false })).toBe(false);

    const rooms = deriveSidebarGroupRooms([
      makeRoom("room-1", "Ops", [
        { memberId: "m-legacy", threadId: "t-legacy", status: "active" },
        { memberId: "m-hidden", threadId: "t-hidden", status: "muted", showInSidebar: false },
        { memberId: "m-visible", threadId: "t-visible", status: "active", showInSidebar: true },
        { memberId: "m-removed", threadId: "t-removed", status: "removed", showInSidebar: false },
      ]),
    ]);

    expect(rooms).toHaveLength(1);
    expect(rooms[0]?.memberThreadIds).toEqual([
      SessionId("t-legacy"),
      SessionId("t-hidden"),
      SessionId("t-visible"),
    ]);
    expect(rooms[0]?.hiddenMemberThreadIds).toEqual([SessionId("t-hidden")]);
  });

  it("gates per-member sidebar visibility toggle on host support and remote peer capability", () => {
    expect(canToggleMemberSidebarVisibility({}, true)).toBe(true);
    expect(canToggleMemberSidebarVisibility({}, false)).toBe(false);
    expect(
      canToggleMemberSidebarVisibility(
        {
          remote: {
            hostId: "remote-peer:p1",
            displayName: "Peer",
            memberSidebarVisibility: true,
          },
        },
        true,
      ),
    ).toBe(true);
    expect(
      canToggleMemberSidebarVisibility(
        {
          remote: {
            hostId: "remote-peer:v34",
            displayName: "Legacy v0.34.0 Peer",
          },
        },
        true,
      ),
    ).toBe(false);
  });

  it("gates shared room memory on remote peer capability while enabling local rooms", () => {
    expect(canAccessGroupSharedMemory({})).toBe(true);
    expect(
      canAccessGroupSharedMemory({
        remote: {
          hostId: "remote-peer:p1",
          displayName: "Peer",
          sharedMemory: true,
        },
      }),
    ).toBe(true);
    expect(
      canAccessGroupSharedMemory({
        remote: {
          hostId: "remote-peer:v34",
          displayName: "Legacy v0.34.0 Peer",
        },
      }),
    ).toBe(false);
  });

  it("gates configurable memoryMaxBytes on dedicated remote capability so v0.35.x peers hide the setting", () => {
    expect(canConfigureGroupSharedMemoryMaxBytes({})).toBe(true);
    expect(
      canConfigureGroupSharedMemoryMaxBytes({
        remote: {
          hostId: "remote-peer:new",
          displayName: "New Peer",
          sharedMemory: true,
          sharedMemoryMaxBytes: true,
        },
      }),
    ).toBe(true);
    expect(
      canConfigureGroupSharedMemoryMaxBytes({
        remote: {
          hostId: "remote-peer:v35",
          displayName: "v0.35.1 Peer",
          sharedMemory: true,
        },
      }),
    ).toBe(false);
  });
});

describe("parseGroupMaxAgentHopsInput", () => {
  it("accepts only non-negative integers in 0..200 and rejects negatives, decimals, and junk", () => {
    expect(parseGroupMaxAgentHopsInput("0")).toBe(0);
    expect(parseGroupMaxAgentHopsInput(" 0 ")).toBe(0);
    expect(parseGroupMaxAgentHopsInput("1")).toBe(1);
    expect(parseGroupMaxAgentHopsInput("10")).toBe(10);
    expect(parseGroupMaxAgentHopsInput("200")).toBe(200);
    for (const invalid of ["-1", "-0", "0.5", "1.5", "201", "1e2", "", "   ", "0a", "abc"]) {
      expect(parseGroupMaxAgentHopsInput(invalid)).toBeNull();
    }
  });
});

describe("parseGroupMemoryMaxKbInput & groupMemoryMaxBytesToKb", () => {
  it("accepts integer KB values in 1..256 and rejects zero, negatives, decimals, and out-of-range strings", () => {
    expect(parseGroupMemoryMaxKbInput("1")).toBe(1);
    expect(parseGroupMemoryMaxKbInput("4")).toBe(4);
    expect(parseGroupMemoryMaxKbInput(" 16 ")).toBe(16);
    expect(parseGroupMemoryMaxKbInput("256")).toBe(256);
    for (const invalid of ["0", "-1", "257", "4.5", "1e2", "", "   ", "16kb", "abc"]) {
      expect(parseGroupMemoryMaxKbInput(invalid)).toBeNull();
    }
  });

  it("converts byte limits to rounded and clamped integer KB values", () => {
    expect(groupMemoryMaxBytesToKb(1_024)).toBe(1);
    expect(groupMemoryMaxBytesToKb(4_096)).toBe(4);
    expect(groupMemoryMaxBytesToKb(16_384)).toBe(16);
    expect(groupMemoryMaxBytesToKb(262_144)).toBe(256);
    expect(groupMemoryMaxBytesToKb(5_000)).toBe(5);
    expect(groupMemoryMaxBytesToKb(512)).toBe(1);
    expect(groupMemoryMaxBytesToKb(500_000)).toBe(256);
  });
});

describe("createRoomMemoryMaxBytesCoordinator", () => {
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 8; i += 1) {
      await Promise.resolve();
    }
  };

  it("overrides non-KiB byte limits, serializes A -> B -> A, re-associates same-target resubmits, and drains queued writes across detach", async () => {
    const roomId = "room-1";
    const pendingHistory: Array<number | null> = [];
    const rollbacks: string[] = [];
    const detachedErrors: string[] = [];
    const coordinator = createRoomMemoryMaxBytesCoordinator();
    const observer = {
      onPendingChange: (next: number | null) => pendingHistory.push(next),
      onRollback: (err: unknown) =>
        rollbacks.push(err instanceof Error ? err.message : String(err)),
    };
    expect(coordinator.attach(roomId, observer)).toBeNull();

    // 1. Non-KiB byte limit (1500 B displays as 1 KB): explicit 1 KB (1024 B) still submits.
    const submittedBytes: number[] = [];
    expect(
      coordinator.submit(roomId, 1_024, 1_500, async (bytes) => {
        submittedBytes.push(bytes);
      }),
    ).toBe(true);
    await flush();
    expect(submittedBytes).toEqual([1_024]);
    expect(pendingHistory).toEqual([1_024, null]);

    // 2. Rapid 4 KB -> 16 KB -> 4 KB while 16 KB is still in-flight serializes 4 KB next.
    let resolveFirst!: () => void;
    let resolveSecond!: () => void;
    const calls: number[] = [];
    const applySerial = (bytes: number): Promise<void> => {
      calls.push(bytes);
      return new Promise<void>((resolve) => {
        if (calls.length === 1) resolveFirst = resolve;
        else resolveSecond = resolve;
      });
    };
    expect(coordinator.submit(roomId, 16_384, 4_096, applySerial)).toBe(true);
    expect(coordinator.submit(roomId, 4_096, 4_096, applySerial)).toBe(true);
    expect(calls).toEqual([16_384]);
    resolveFirst();
    await flush();
    expect(calls).toEqual([16_384, 4_096]);
    resolveSecond();
    await flush();
    expect(rollbacks).toEqual([]);

    // 3. Stale failure when a newer submit is queued must not roll back or drop the newer submit.
    let rejectStale!: (err: Error) => void;
    let resolveNewer!: () => void;
    const raceCalls: number[] = [];
    const applyRace = (bytes: number): Promise<void> => {
      raceCalls.push(bytes);
      return new Promise<void>((resolve, reject) => {
        if (raceCalls.length === 1) rejectStale = reject;
        else resolveNewer = resolve;
      });
    };
    expect(coordinator.submit(roomId, 16_384, 4_096, applyRace)).toBe(true);
    expect(coordinator.submit(roomId, 32_768, 4_096, applyRace)).toBe(true);
    rejectStale(new Error("stale failure"));
    await flush();
    expect(rollbacks).toEqual([]);
    expect(raceCalls).toEqual([16_384, 32_768]);
    resolveNewer();
    await flush();
    expect(rollbacks).toEqual([]);

    // 4. Unsubmitted typing during in-flight request suppresses rollback on failure.
    let rejectDuringEdit!: (err: Error) => void;
    expect(
      coordinator.submit(
        roomId,
        16_384,
        4_096,
        () => new Promise<void>((_, reject) => (rejectDuringEdit = reject)),
      ),
    ).toBe(true);
    coordinator.markEdited(roomId);
    rejectDuringEdit(new Error("superseded by typing"));
    await flush();
    expect(rollbacks).toEqual([]);

    // 5. Editing to 32 then back to 16 and explicitly re-submitting re-associates failure ownership.
    let rejectResubmitted!: (err: Error) => void;
    expect(
      coordinator.submit(
        roomId,
        16_384,
        4_096,
        () => new Promise<void>((_, reject) => (rejectResubmitted = reject)),
      ),
    ).toBe(true);
    coordinator.markEdited(roomId);
    expect(coordinator.submit(roomId, 16_384, 4_096, async () => {})).toBe(false);
    rejectResubmitted(new Error("resubmitted failure"));
    await flush();
    expect(rollbacks).toEqual(["resubmitted failure"]);

    // 6. Detaching on room switch/unmount still drains queued writes and reports detached failures.
    let resolveBeforeNav!: () => void;
    let rejectAfterNav!: (err: Error) => void;
    const navCalls: number[] = [];
    const applyNav = (bytes: number): Promise<void> => {
      navCalls.push(bytes);
      return new Promise<void>((resolve, reject) => {
        if (navCalls.length === 1) resolveBeforeNav = resolve;
        else rejectAfterNav = reject;
      });
    };
    const onDetachedError = (err: unknown) =>
      detachedErrors.push(err instanceof Error ? err.message : String(err));
    expect(coordinator.submit(roomId, 16_384, 4_096, applyNav, onDetachedError)).toBe(true);
    expect(coordinator.submit(roomId, 32_768, 4_096, applyNav, onDetachedError)).toBe(true);
    coordinator.detach(roomId, observer);
    resolveBeforeNav();
    await flush();
    expect(navCalls).toEqual([16_384, 32_768]);
    // Re-attaching before the queued write finishes surfaces the in-flight target immediately.
    expect(coordinator.getPendingBytes(roomId)).toBe(32_768);
    expect(coordinator.attach(roomId, observer)).toBe(32_768);
    coordinator.detach(roomId, observer);
    rejectAfterNav(new Error("background save failed"));
    await flush();
    expect(rollbacks).toEqual(["resubmitted failure"]);
    expect(detachedErrors).toEqual(["background save failed"]);

    // 7. Typing an unsubmitted draft, leaving, and re-attaching restores pending ownership so failure rolls back;
    //    typing again after re-attach still suppresses rollback.
    let resolveFirstReattach!: () => void;
    let rejectQueuedReattach!: (err: Error) => void;
    const reattachCalls: number[] = [];
    const applyReattach = (bytes: number): Promise<void> => {
      reattachCalls.push(bytes);
      return new Promise<void>((resolve, reject) => {
        if (reattachCalls.length === 1) resolveFirstReattach = resolve;
        else rejectQueuedReattach = reject;
      });
    };
    expect(coordinator.attach(roomId, observer)).toBeNull();
    expect(coordinator.submit(roomId, 16_384, 4_096, applyReattach)).toBe(true);
    expect(coordinator.submit(roomId, 32_768, 4_096, applyReattach)).toBe(true);
    // Unsubmitted edit to 64 before leaving.
    coordinator.markEdited(roomId);
    coordinator.detach(roomId, observer);
    // Re-attach restores pending 32 and re-associates failure ownership.
    expect(coordinator.attach(roomId, observer)).toBe(32_768);
    resolveFirstReattach();
    await flush();
    rejectQueuedReattach(new Error("reattached save failed"));
    await flush();
    expect(rollbacks).toEqual(["resubmitted failure", "reattached save failed"]);
    expect(coordinator.getPendingBytes(roomId)).toBeNull();

    // New edit AFTER re-attach still protects the new draft from rollback.
    let rejectAfterReattachEdit!: (err: Error) => void;
    expect(
      coordinator.submit(
        roomId,
        16_384,
        4_096,
        () => new Promise<void>((_, reject) => (rejectAfterReattachEdit = reject)),
      ),
    ).toBe(true);
    coordinator.detach(roomId, observer);
    expect(coordinator.attach(roomId, observer)).toBe(16_384);
    coordinator.markEdited(roomId);
    rejectAfterReattachEdit(new Error("edited after reattach"));
    await flush();
    expect(rollbacks).toEqual(["resubmitted failure", "reattached save failed"]);

    // 8. Discarding an invalid/unsubmitted draft via reassociatePending restores rollback ownership,
    //    while another markEdited afterwards suppresses rollback again.
    let rejectAfterRestore!: (err: Error) => void;
    expect(
      coordinator.submit(
        roomId,
        16_384,
        4_096,
        () => new Promise<void>((_, reject) => (rejectAfterRestore = reject)),
      ),
    ).toBe(true);
    coordinator.markEdited(roomId);
    expect(coordinator.reassociatePending(roomId)).toBe(16_384);
    rejectAfterRestore(new Error("failed after draft discarded"));
    await flush();
    expect(rollbacks).toEqual([
      "resubmitted failure",
      "reattached save failed",
      "failed after draft discarded",
    ]);
    expect(coordinator.reassociatePending(roomId)).toBeNull();
  });
});

describe("mergeRoomSnapshot", () => {
  it("preserves newer core room progress while still adopting higher memoryVersion from late responses", () => {
    const newerCore = makeRoom("room-1", "Ops", [{ memberId: "m1", threadId: "t1" }], {
      lastSeq: 10,
      rosterVersion: 3,
      humanEpoch: 2,
      memoryVersion: 1,
      updatedAt: "2026-06-01T10:10:00.000Z",
    });
    const staleMemoryResponse = makeRoom("room-1", "Ops", [{ memberId: "m1", threadId: "t1" }], {
      lastSeq: 8,
      rosterVersion: 2,
      humanEpoch: 2,
      memoryVersion: 2,
      updatedAt: "2026-06-01T10:11:00.000Z",
    });

    const merged = mergeRoomSnapshot(newerCore, staleMemoryResponse);
    expect(merged.lastSeq).toBe(10);
    expect(merged.rosterVersion).toBe(3);
    expect(merged.memoryVersion).toBe(2);
    expect(merged.updatedAt).toBe("2026-06-01T10:11:00.000Z");

    const newerCoreOlderMemory = makeRoom("room-1", "Ops", [{ memberId: "m1", threadId: "t1" }], {
      lastSeq: 12,
      rosterVersion: 3,
      humanEpoch: 2,
      memoryVersion: 1,
      updatedAt: "2026-06-01T10:12:00.000Z",
    });
    const merged2 = mergeRoomSnapshot(merged, newerCoreOlderMemory);
    expect(merged2.lastSeq).toBe(12);
    expect(merged2.memoryVersion).toBe(2);
  });
});
