import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  LEGACY_MAX_GROUP_AGENT_HOPS,
  groupRoomSchema,
  groupTaskSchema,
  harnessIdSchema,
  hostThreadIdSchema,
  nativeSessionRefSchema,
  resolveGroupMaxAgentHops,
  type GroupMessage,
  type GroupRoom,
  type GroupTask,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MappingStore } from "../src/index.js";

const timestamp = "2026-01-01T00:00:00.000Z";
const harnessId = harnessIdSchema.parse("pi");

function sampleRoom(overrides: Partial<GroupRoom> = {}): GroupRoom {
  return groupRoomSchema.parse({
    roomId: randomUUID(),
    title: "Review",
    defaultCwd: "/synthetic",
    lastSeq: 0,
    rosterVersion: 0,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: timestamp,
    updatedAt: timestamp,
    members: [],
    ...overrides,
  });
}

function sampleMessage(roomId: string, seq: number): GroupMessage {
  return {
    roomId,
    seq,
    messageId: randomUUID(),
    senderType: "user",
    content: `Message ${seq}\nSecond line`,
    mentionedMemberIds: [],
    hopCount: 0,
    createdAt: timestamp,
  };
}

function sampleTask(
  roomId: string,
  shortId: number,
  overrides: Partial<GroupTask> = {},
): GroupTask {
  return groupTaskSchema.parse({
    taskId: randomUUID(),
    shortId,
    roomId,
    title: `Task ${shortId}`,
    status: "todo",
    needsHuman: false,
    createdByType: "user",
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  });
}

describe("MappingStore Group Rooms", () => {
  let directory: string;
  let store: MappingStore;
  let diagnostics: string[];

  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-groups-"));
    diagnostics = [];
    store = new MappingStore({ directory, diagnose: (message) => diagnostics.push(message) });
    await store.initialize();
  });

  afterEach(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  function groupFile(name: string): string {
    return path.join(directory, "groups", name);
  }

  it("persists rooms and messages across restart and lists by descending updatedAt with stable ties", async () => {
    const earlier = sampleRoom({ roomId: "00000000-0000-4000-a000-000000000001" });
    const tied = sampleRoom({ roomId: "00000000-0000-4000-a000-000000000002" });
    const newer = sampleRoom({ lastSeq: 1, updatedAt: "2026-01-01T00:00:01.000Z" });
    const message = sampleMessage(newer.roomId, 1);
    await expect(store.getGroupRoom(earlier.roomId)).resolves.toBeNull();
    for (const room of [tied, newer, earlier])
      await expect(store.saveGroupRoom(room)).resolves.toEqual(room);
    await expect(store.appendGroupMessage(message)).resolves.toEqual(message);
    expect(JSON.parse(await readFile(groupFile(`${newer.roomId}.json`), "utf8"))).toEqual(newer);
    expect(await readFile(groupFile(`${newer.roomId}.messages.jsonl`), "utf8")).toBe(
      `${JSON.stringify(message)}\n`,
    );

    await store.close();
    store = new MappingStore({ directory });
    await store.initialize();
    await expect(store.getGroupRoom(newer.roomId)).resolves.toEqual(newer);
    await expect(store.listGroupRooms()).resolves.toEqual([newer, earlier, tied]);
    await expect(store.readGroupMessages(newer.roomId)).resolves.toEqual({
      messages: [message],
      hasMore: false,
    });
  });

  it("serializes appends, rejects reused sequences, and pages backward within an inclusive range", async () => {
    const { roomId } = await store.saveGroupRoom(sampleRoom());
    const messages = [1, 2, 3, 4, 5].map((seq) => sampleMessage(roomId, seq));
    await Promise.all(messages.map((message) => store.appendGroupMessage(message)));
    await expect(store.appendGroupMessage(sampleMessage(roomId, 5))).rejects.toThrow(/seq/u);
    await expect(store.readGroupMessages(roomId, { fromSeq: 2, toSeq: 4 })).resolves.toEqual({
      messages: messages.slice(1, 4),
      hasMore: false,
    });
    await expect(
      store.readGroupMessages(roomId, { fromSeq: 2, toSeq: 5, limit: 2 }),
    ).resolves.toEqual({
      messages: messages.slice(3),
      hasMore: true,
    });
    await expect(
      store.readGroupMessages(roomId, { fromSeq: 2, beforeSeq: 4, limit: 2 }),
    ).resolves.toEqual({
      messages: messages.slice(1, 3),
      hasMore: false,
    });
  });

  it("skips a malformed JSONL line, diagnoses its location, and preserves valid neighbors", async () => {
    const { roomId } = await store.saveGroupRoom(sampleRoom());
    const first = sampleMessage(roomId, 1);
    const third = sampleMessage(roomId, 3);
    const file = groupFile(`${roomId}.messages.jsonl`);
    await writeFile(file, `${JSON.stringify(first)}\n{bad json\n${JSON.stringify(third)}`);
    await expect(store.readGroupMessages(roomId)).resolves.toEqual({
      messages: [first, third],
      hasMore: false,
    });
    expect(diagnostics).toEqual([expect.stringContaining(`${file}:2:`)]);

    const fourth = sampleMessage(roomId, 4);
    await store.appendGroupMessage(fourth);
    await expect(store.readGroupMessages(roomId, { beforeSeq: 5, limit: 2 })).resolves.toEqual({
      messages: [third, fourth],
      hasMore: true,
    });
  });

  it("deletes both room files without modifying its member's Thread", async () => {
    const threadId = hostThreadIdSchema.parse("external-member");
    await store.createProvisional({
      hostThreadId: threadId,
      createRequestId: "create-external-member",
      harnessId,
      cwd: "/synthetic",
      transportModelId: "codexhost/pi-native",
      ephemeral: false,
      historyMode: "paginated",
    });
    await store.commitReady({
      hostThreadId: threadId,
      nativeSessionRef: nativeSessionRefSchema.parse({
        harnessId,
        nativeSessionId: "native-member",
        formatVersion: 1,
      }),
    });
    const thread = await store.getThread(threadId);
    const { roomId } = await store.saveGroupRoom(
      sampleRoom({
        members: [
          {
            memberId: randomUUID(),
            threadId,
            harnessId,
            handle: "reviewer",
            displayName: "Reviewer",
            status: "active",
            joinedAtSeq: 0,
            lastDeliveredSeq: 0,
            lastRosterVersion: 0,
            lastMemoryVersion: 0,
            lastBoardVersion: 0,
            createdAt: timestamp,
          },
        ],
      }),
    );
    await store.appendGroupMessage(sampleMessage(roomId, 1));
    await store.writeGroupMemory(roomId, "# Shared Notes\nKeep interfaces stable.");
    await store.writeGroupTasks(roomId, {
      nextShortId: 2,
      tasks: [sampleTask(roomId, 1)],
    });

    await expect(store.deleteGroupRoom(roomId)).resolves.toBe(true);
    await expect(store.deleteGroupRoom(roomId)).resolves.toBe(false);
    for (const suffix of [".json", ".messages.jsonl", ".memory.md", ".tasks.json"]) {
      await expect(readFile(groupFile(`${roomId}${suffix}`))).rejects.toMatchObject({
        code: "ENOENT",
      });
    }
    expect(thread).not.toBeNull();
    await expect(store.getThread(threadId)).resolves.toEqual(thread);
  });

  it("persists unlimited and >20 hop limits with v0.34.0-compatible maxAgentHops on disk", async () => {
    const unlimited = await store.saveGroupRoom(
      sampleRoom({ maxAgentHops: 0, relayHopLimit: undefined }),
    );
    expect(unlimited).toMatchObject({
      maxAgentHops: LEGACY_MAX_GROUP_AGENT_HOPS,
      relayHopLimit: 0,
    });
    expect(resolveGroupMaxAgentHops(unlimited)).toBe(0);
    expect(JSON.parse(await readFile(groupFile(`${unlimited.roomId}.json`), "utf8"))).toMatchObject(
      {
        maxAgentHops: LEGACY_MAX_GROUP_AGENT_HOPS,
        relayHopLimit: 0,
      },
    );

    const highCap = await store.saveGroupRoom(
      sampleRoom({ maxAgentHops: 150, relayHopLimit: undefined }),
    );
    expect(highCap).toMatchObject({
      maxAgentHops: LEGACY_MAX_GROUP_AGENT_HOPS,
      relayHopLimit: 150,
    });
    expect(resolveGroupMaxAgentHops(highCap)).toBe(150);

    // Unnormalized dev files on disk are also normalized on read.
    const unnormalizedId = randomUUID();
    await writeFile(
      groupFile(`${unnormalizedId}.json`),
      JSON.stringify({ ...sampleRoom({ roomId: unnormalizedId }), maxAgentHops: 0 }),
    );
    const loaded = await store.getGroupRoom(unnormalizedId);
    expect(loaded).toMatchObject({
      maxAgentHops: LEGACY_MAX_GROUP_AGENT_HOPS,
      relayHopLimit: 0,
    });
    expect(resolveGroupMaxAgentHops(loaded!)).toBe(0);
  });

  it("persists, clears, and reloads shared room memory across restart", async () => {
    const { roomId } = await store.saveGroupRoom(sampleRoom());
    await expect(store.readGroupMemory(roomId)).resolves.toBe("");

    await expect(store.writeGroupMemory(roomId, "# Goal\nShip v1\n")).resolves.toBe(
      "# Goal\nShip v1\n",
    );
    expect(await readFile(groupFile(`${roomId}.memory.md`), "utf8")).toBe("# Goal\nShip v1\n");

    await store.close();
    store = new MappingStore({ directory });
    await store.initialize();
    await expect(store.readGroupMemory(roomId)).resolves.toBe("# Goal\nShip v1\n");

    await expect(store.writeGroupMemory(roomId, "")).resolves.toBe("");
    await expect(store.readGroupMemory(roomId)).resolves.toBe("");
    await expect(readFile(groupFile(`${roomId}.memory.md`))).rejects.toMatchObject({
      code: "ENOENT",
    });

    const missingRoomId = randomUUID();
    await expect(store.writeGroupMemory(missingRoomId, "orphan")).rejects.toThrow(/not found/u);
  });

  it("persists, reloads, normalizes, and diagnoses group task boards across restart", async () => {
    const { roomId } = await store.saveGroupRoom(sampleRoom());
    await expect(store.readGroupTasks(roomId)).resolves.toEqual({ nextShortId: 1, tasks: [] });

    const t1 = sampleTask(roomId, 1, { status: "in_progress", progressNote: "Working" });
    const t2 = sampleTask(roomId, 3, { status: "blocked", needsHuman: true });
    // Even if nextShortId is smaller than max shortId + 1, writeGroupTasks normalizes it.
    const saved = await store.writeGroupTasks(roomId, { nextShortId: 2, tasks: [t1, t2] });
    expect(saved).toEqual({ nextShortId: 4, tasks: [t1, t2] });
    expect(JSON.parse(await readFile(groupFile(`${roomId}.tasks.json`), "utf8"))).toEqual(saved);

    await store.close();
    store = new MappingStore({ directory, diagnose: (message) => diagnostics.push(message) });
    await store.initialize();
    await expect(store.readGroupTasks(roomId)).resolves.toEqual(saved);

    // Rejects tasks belonging to a different room or writing to a missing room.
    const otherRoomId = randomUUID();
    await expect(
      store.writeGroupTasks(roomId, {
        nextShortId: 5,
        tasks: [sampleTask(otherRoomId, 4)],
      }),
    ).rejects.toThrow(/room ID/u);
    await expect(store.writeGroupTasks(otherRoomId, { nextShortId: 1, tasks: [] })).rejects.toThrow(
      /not found/u,
    );

    // Corrupt tasks file rejects rather than silently returning an empty board (preventing overwrite on subsequent writes) and emits a diagnostic.
    const file = groupFile(`${roomId}.tasks.json`);
    await writeFile(file, "{bad json");
    await expect(store.readGroupTasks(roomId)).rejects.toThrow();
    expect(diagnostics).toEqual([expect.stringContaining(file)]);
  });
});
