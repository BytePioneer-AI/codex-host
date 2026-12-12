import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MappingStore } from "@codexhost/mapping-store";
import {
  GROUPS_GET_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  groupRoomSchema,
  hostThreadIdSchema,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { GroupRoomHost } from "../src/group-room-host.js";
import { closeFixture, createFixture, startExternalThread } from "./app-server-host-fixture.js";

const timestamp = "2026-01-01T00:00:00.000Z";
let directory: string;
let store: MappingStore;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "codexhost-seat-backfill-"));
  store = new MappingStore({ directory });
  await store.initialize();
});

afterEach(async () => {
  await store.close();
  await rm(directory, { recursive: true, force: true });
});

async function legacyRoom({
  updatedAt = timestamp,
  history = ["recent"],
  logged = ["from-log"],
} = {}) {
  const memberId = randomUUID();
  const room = await store.saveGroupRoom(
    groupRoomSchema.parse({
      roomId: randomUUID(),
      title: "Room",
      defaultCwd: "/synthetic",
      lastSeq: logged.length,
      rosterVersion: 2,
      humanEpoch: 1,
      relayPaused: false,
      pinned: false,
      createdAt: timestamp,
      updatedAt,
      members: [
        {
          memberId,
          threadId: "current",
          formerThreadIds: history,
          handle: "member",
          displayName: "Member",
          harnessId: "pi",
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 1,
          lastRosterVersion: 2,
          createdAt: timestamp,
        },
      ],
    }),
  );
  for (const [index, threadId] of logged.entries()) {
    await store.appendGroupMessage({
      roomId: room.roomId,
      messageId: randomUUID(),
      seq: index + 1,
      senderType: "agent",
      senderMemberId: memberId,
      senderThreadId: hostThreadIdSchema.parse(threadId),
      content: "Archived reply",
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: timestamp,
    });
  }
  return room;
}

function groupHost() {
  return new GroupRoomHost({
    store,
    getRole: async () => null,
    getThread: async () => null,
    createThread: async () => {
      throw new Error("unexpected thread creation");
    },
    startTurn: async () => {
      throw new Error("unexpected wake");
    },
    activeTurn: () => undefined,
    changed: () => {},
    diagnose: () => {},
  });
}

function pauseScan() {
  const read = store.readFormerGroupSeatThreads.bind(store);
  const ready = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const scan = vi
    .spyOn(store, "readFormerGroupSeatThreads")
    .mockImplementationOnce(async (...args) => {
      const result = await read(...args);
      ready.resolve();
      await resume.promise;
      return result;
    });
  return { ready: ready.promise, resume: resume.resolve, scan };
}

it("commits the roster and version together and retries only unfinished rooms on restart", async () => {
  const failed = await legacyRoom({ updatedAt: "2026-01-02T00:00:00.000Z" });
  const recent = Array.from({ length: 31 }, (_, index) => `from-rebind-${index}`);
  const good = await legacyRoom({ history: recent, logged: ["older", "newer", "latest"] });
  const scan = vi.spyOn(store, "readFormerGroupSeatThreads");
  const save = store.saveGroupRoom.bind(store);
  const fault = vi.spyOn(store, "saveGroupRoom").mockImplementation(async (room) => {
    if (room.roomId === failed.roomId && room.formerSeatHistoryVersion === 1) {
      throw new Error("simulated write failure");
    }
    return save(room);
  });
  const first = groupHost();
  try {
    const { room: fresh } = await first.create({ defaultCwd: "/synthetic", members: [] });
    expect(fresh.formerSeatHistoryVersion).toBe(1);
    await first.backfillFormerSeatThreads();
    expect(scan.mock.calls.map(([room]) => room.roomId).sort()).toEqual(
      [failed.roomId, good.roomId].sort(),
    );
    expect(await store.getGroupRoom(failed.roomId)).toEqual(failed);
    expect(await store.getGroupRoom(good.roomId)).toEqual({
      ...good,
      formerSeatHistoryVersion: 1,
      members: [{ ...good.members[0], formerThreadIds: ["latest", ...recent] }],
    });
  } finally {
    first.close();
    fault.mockRestore();
  }
  scan.mockClear();
  const restarted = groupHost();
  try {
    await restarted.backfillFormerSeatThreads();
    expect(scan.mock.calls.map(([room]) => room.roomId)).toEqual([failed.roomId]);
    expect(await store.getGroupRoom(failed.roomId)).toEqual({
      ...failed,
      formerSeatHistoryVersion: 1,
      members: [{ ...failed.members[0], formerThreadIds: ["from-log", "recent"] }],
    });
  } finally {
    restarted.close();
  }
});

it("serves requests during the startup scan and merges into the latest seat binding", async () => {
  const {
    roomId,
    members: [member],
  } = await legacyRoom();
  const gate = pauseScan();
  const fixture = createFixture({
    mappingStore: store,
    mappingStoreDirectory: directory,
    closeMappingStoreOnExit: false,
  });
  try {
    await gate.ready;
    await fixture.ready;
    expect(await fixture.host.handleClientRequest(GROUPS_LIST_METHOD, {})).toMatchObject({
      result: { rooms: [{ roomId }] },
    });
    expect(await fixture.host.handleClientRequest(GROUPS_GET_METHOD, { roomId })).toMatchObject({
      result: { room: { roomId } },
    });
    const threadId = await startExternalThread(fixture, "codexhost/pi-native");
    expect(
      await fixture.host.handleClientRequest(GROUPS_REBIND_MEMBER_METHOD, {
        roomId,
        memberId: member!.memberId,
        threadId,
      }),
    ).toMatchObject({ result: { member: { threadId } } });
    gate.resume();
    await vi.waitFor(async () =>
      expect(await store.getGroupRoom(roomId)).toMatchObject({
        formerSeatHistoryVersion: 1,
        members: [{ threadId, formerThreadIds: ["from-log", "recent", "current"] }],
      }),
    );
    expect(gate.scan.mock.calls.map(([room]) => room.roomId)).toEqual([roomId]);
  } finally {
    gate.resume();
    await closeFixture(fixture);
  }
});

it("serializes a direct Remote Control seat update with the primary connection's migration commit", async () => {
  const {
    roomId,
    members: [member],
  } = await legacyRoom();
  const locks = new Map<string, Promise<unknown>>();
  const connect = (primary: boolean) =>
    createFixture({
      mappingStore: store,
      mappingStoreDirectory: directory,
      closeMappingStoreOnExit: false,
      remoteControlGroupRooms: { locks, primary },
    });
  const scan = vi.spyOn(store, "readFormerGroupSeatThreads");
  const committing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const save = store.saveGroupRoom.bind(store);
  vi.spyOn(store, "saveGroupRoom").mockImplementation(async (room) => {
    if (room.formerSeatHistoryVersion === 1) {
      committing.resolve();
      await resume.promise;
    }
    return save(room);
  });

  const secondary = connect(false);
  let primary: typeof secondary | undefined;
  try {
    await secondary.ready;
    await secondary.host.handleClientRequest(GROUPS_LIST_METHOD, {});
    expect(scan.mock.calls).toHaveLength(0);
    primary = connect(true);
    await Promise.all([primary.ready, committing.promise]);

    const update = secondary.host.handleClientRequest(GROUPS_UPDATE_MEMBER_METHOD, {
      roomId,
      memberId: member!.memberId,
      note: "Changed on the direct connection",
    });
    // An unrelated room read can finish while the primary still holds the migration write.
    await secondary.host.handleClientRequest(GROUPS_GET_METHOD, { roomId: randomUUID() });
    resume.resolve();

    const expected = {
      formerSeatHistoryVersion: 1,
      members: [
        { note: "Changed on the direct connection", formerThreadIds: ["from-log", "recent"] },
      ],
    };
    expect(await update).toMatchObject({ result: { room: expected } });
    expect(await store.getGroupRoom(roomId)).toMatchObject(expected);
    expect(scan.mock.calls.map(([room]) => room.roomId)).toEqual([roomId]);
  } finally {
    resume.resolve();
    await closeFixture(secondary);
    if (primary) await closeFixture(primary);
  }
});

it.each(["delete", "shutdown"] as const)("discards a scanned result after %s", async (action) => {
  const room = await legacyRoom();
  const gate = pauseScan();
  const host = groupHost();
  const migration = host.backfillFormerSeatThreads();
  try {
    await gate.ready;
    if (action === "delete") {
      await host.delete({ roomId: room.roomId });
    } else {
      host.close();
    }
    gate.resume();
    await migration;
    expect(await store.getGroupRoom(room.roomId)).toEqual(action === "delete" ? null : room);
  } finally {
    gate.resume();
    host.close();
  }
});

it("does not backfill former threads from messages sent on a different Host", async () => {
  const room = await legacyRoom({ history: [], logged: [] });
  const member = room.members[0]!;
  await store.appendGroupMessage({
    messageId: randomUUID(),
    roomId: room.roomId,
    seq: 1,
    senderType: "agent",
    senderMemberId: member.memberId,
    senderDisplayName: member.displayName,
    senderHandle: member.handle,
    senderHarnessId: member.harnessId,
    senderThreadId: hostThreadIdSchema.parse("remote-prev-thread"),
    senderHostId: "remote-peer:studio-a",
    content: "from remote peer",
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: timestamp,
  });
  await store.appendGroupMessage({
    messageId: randomUUID(),
    roomId: room.roomId,
    seq: 2,
    senderType: "agent",
    senderMemberId: member.memberId,
    senderDisplayName: member.displayName,
    senderHandle: member.handle,
    senderHarnessId: member.harnessId,
    senderThreadId: hostThreadIdSchema.parse("local-prev-thread"),
    content: "from local host",
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: timestamp,
  });

  const host = groupHost();
  try {
    await host.backfillFormerSeatThreads();
    const migrated = await store.getGroupRoom(room.roomId);
    expect(migrated?.formerSeatHistoryVersion).toBe(1);
    expect(migrated?.members[0]?.formerThreadIds).toEqual(["local-prev-thread"]);
  } finally {
    host.close();
  }
});
