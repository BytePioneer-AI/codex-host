import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  GROUP_MEMORY_HISTORY_MAX_ENTRIES,
  LEGACY_MAX_GROUP_AGENT_HOPS,
  groupRoomSchema,
  harnessIdSchema,
  hostThreadIdSchema,
  jsonValueSchema,
  nativeSessionRefSchema,
  resolveGroupMaxAgentHops,
  type GroupMemoryStoreState,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GroupRooms } from "../src/group-rooms.js";
import { GroupMemoryItemsCorruptError, MappingStore } from "../src/index.js";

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
            createdAt: timestamp,
          },
        ],
      }),
    );
    await store.appendGroupMessage(sampleMessage(roomId, 1));
    await store.writeGroupMemory(roomId, "# Shared Notes\nKeep interfaces stable.");

    await expect(store.deleteGroupRoom(roomId)).resolves.toBe(true);
    await expect(store.deleteGroupRoom(roomId)).resolves.toBe(false);
    for (const suffix of [".json", ".messages.jsonl", ".memory.md"]) {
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

  it("appends incrementally across long logs, invalidates cache on external disk changes, and isolates returned room clones", async () => {
    const saved = await store.saveGroupRoom(sampleRoom({ title: "Long Room" }));
    const { roomId } = saved;

    // Mutating a returned room snapshot must never leak into the internal cache.
    const firstRead = await store.getGroupRoom(roomId);
    expect(firstRead).not.toBeNull();
    firstRead!.title = "Mutated Locally";
    const secondRead = await store.getGroupRoom(roomId);
    expect(secondRead?.title).toBe("Long Room");

    const total = 150;
    for (let seq = 1; seq <= total; seq += 1) {
      await store.appendGroupMessage(sampleMessage(roomId, seq));
    }

    const tail = await store.readGroupMessages(roomId, { limit: 20 });
    expect(tail.hasMore).toBe(true);
    expect(tail.messages.map((m) => m.seq)).toEqual(
      Array.from({ length: 20 }, (_, i) => total - 19 + i),
    );

    const middle = await store.readGroupMessages(roomId, { fromSeq: 40, beforeSeq: 65, limit: 10 });
    expect(middle.hasMore).toBe(true);
    expect(middle.messages.map((m) => m.seq)).toEqual(Array.from({ length: 10 }, (_, i) => 55 + i));

    // External rewrite of the JSONL file invalidates the stat-backed cache transparently.
    const replaced = [sampleMessage(roomId, 1), sampleMessage(roomId, 2)];
    await writeFile(
      groupFile(`${roomId}.messages.jsonl`),
      replaced.map((m) => `${JSON.stringify(m)}\n`).join(""),
    );
    await expect(store.readGroupMessages(roomId)).resolves.toEqual({
      messages: replaced,
      hasMore: false,
    });
  });

  it("isolates returned message clones, avoids duplicates under concurrent reads/appends, and evicts over-budget rooms", async () => {
    const saved = await store.saveGroupRoom(sampleRoom({ title: "Isolated Room" }));
    const { roomId } = saved;
    const memberId = randomUUID();

    const appended = await store.appendGroupMessage({
      ...sampleMessage(roomId, 1),
      mentionedMemberIds: [memberId],
      attachments: [
        {
          attachmentId: randomUUID(),
          kind: "file",
          path: "/repo/a.ts",
          name: "a.ts",
          bytes: 42,
        },
      ],
    });
    appended.content = "Mutated after append";
    appended.mentionedMemberIds.push(randomUUID());
    if (appended.attachments?.[0]) appended.attachments[0].name = "hacked.ts";

    const read1 = await store.readGroupMessages(roomId);
    expect(read1.messages[0]?.content).toBe("Message 1\nSecond line");
    expect(read1.messages[0]?.mentionedMemberIds).toEqual([memberId]);
    expect(read1.messages[0]?.attachments?.[0]?.name).toBe("a.ts");

    // Mutating the read result must not leak back into cache either.
    read1.messages[0]!.content = "Mutated after read";
    read1.messages[0]!.mentionedMemberIds.push(randomUUID());
    read1.messages[0]!.attachments![0]!.name = "hacked-2.ts";

    const read2 = await store.readGroupMessages(roomId);
    expect(read2.messages[0]?.content).toBe("Message 1\nSecond line");
    expect(read2.messages[0]?.mentionedMemberIds).toEqual([memberId]);
    expect(read2.messages[0]?.attachments?.[0]?.name).toBe("a.ts");

    // Concurrent reads interleaved with appends must never duplicate cached messages.
    for (let seq = 2; seq <= 15; seq += 1) {
      await Promise.all([
        store.appendGroupMessage(sampleMessage(roomId, seq)),
        store.readGroupMessages(roomId),
        store.readGroupMessages(roomId, { limit: 5 }),
      ]);
    }
    const finalRead = await store.readGroupMessages(roomId);
    expect(finalRead.messages.map((m) => m.seq)).toEqual(
      Array.from({ length: 15 }, (_, i) => i + 1),
    );

    // Same-size atomic replacement of the message log before an append must invalidate cached text.
    const replacedRoom = await store.saveGroupRoom(sampleRoom({ title: "Same-Size Replace" }));
    const msg1A = { ...sampleMessage(replacedRoom.roomId, 1), content: "AAAA" };
    await store.appendGroupMessage(msg1A);
    const msg1B = { ...msg1A, content: "BBBB" };
    const logPath = groupFile(`${replacedRoom.roomId}.messages.jsonl`);
    const swapPath = `${logPath}.swap`;
    await writeFile(swapPath, `${JSON.stringify(msg1B)}\n`);
    await rename(swapPath, logPath);
    await store.appendGroupMessage({ ...sampleMessage(replacedRoom.roomId, 2), content: "CCCC" });
    const afterSwap = await store.readGroupMessages(replacedRoom.roomId);
    expect(afterSwap.messages.map((m) => m.content)).toEqual(["BBBB", "CCCC"]);

    // A room whose history exceeds the total message budget is evicted cleanly without losing reads.
    const tightDir = path.join(directory, "tight-budget");
    const tightRooms = new GroupRooms(tightDir, undefined, { maxCachedTotalMessages: 3 });
    await tightRooms.initialize();
    const tightRoom = await tightRooms.save(sampleRoom({ title: "Tight Budget" }));
    for (let seq = 1; seq <= 5; seq += 1) {
      await tightRooms.appendMessage(sampleMessage(tightRoom.roomId, seq));
    }
    const allTight = await tightRooms.readMessages(tightRoom.roomId);
    expect(allTight.messages.map((m) => m.seq)).toEqual([1, 2, 3, 4, 5]);
    const pagedTight = await tightRooms.readMessages(tightRoom.roomId, { limit: 2 });
    expect(pagedTight.messages.map((m) => m.seq)).toEqual([4, 5]);
    expect(pagedTight.hasMore).toBe(true);
  });

  it("strips explicit undefined own-properties before caching and returning saved rooms and appended messages", async () => {
    const memberId = randomUUID();
    const saved = await store.saveGroupRoom({
      ...sampleRoom({ title: "Undefined Props Room" }),
      unmentionedMemberId: undefined,
      members: [
        {
          memberId,
          threadId: hostThreadIdSchema.parse("thread-undefined-member"),
          handle: "alice",
          displayName: "Alice",
          note: undefined,
          harnessId,
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 0,
          lastMemoryVersion: 0,
          createdAt: timestamp,
        },
      ],
    });
    expect(Object.hasOwn(saved, "unmentionedMemberId")).toBe(false);
    expect(Object.hasOwn(saved.members[0]!, "note")).toBe(false);
    expect(() => jsonValueSchema.parse(saved)).not.toThrow();

    const cachedRoom = await store.getGroupRoom(saved.roomId);
    expect(cachedRoom).not.toBeNull();
    expect(Object.hasOwn(cachedRoom!, "unmentionedMemberId")).toBe(false);
    expect(Object.hasOwn(cachedRoom!.members[0]!, "note")).toBe(false);
    expect(() => jsonValueSchema.parse(cachedRoom)).not.toThrow();

    const appended = await store.appendGroupMessage({
      ...sampleMessage(saved.roomId, 1),
      senderType: "agent",
      senderMemberId: memberId,
      senderHandle: "alice",
      senderName: "Alice",
      senderThreadId: saved.members[0]!.threadId,
      sourceTurnId: undefined,
    });
    expect(Object.hasOwn(appended, "sourceTurnId")).toBe(false);
    expect(() => jsonValueSchema.parse(appended)).not.toThrow();

    const cachedMessages = await store.readGroupMessages(saved.roomId);
    expect(cachedMessages.messages).toHaveLength(1);
    expect(Object.hasOwn(cachedMessages.messages[0]!, "sourceTurnId")).toBe(false);
    expect(() => jsonValueSchema.parse(cachedMessages)).not.toThrow();
  });

  it("persists structured memory items and bounded rollback history, tolerates corrupt history lines, and prunes files on room delete", async () => {
    const { roomId } = await store.saveGroupRoom(sampleRoom({ title: "Reinforced Room" }));
    await expect(store.readGroupMemoryItems(roomId)).resolves.toBeNull();
    await expect(store.readGroupMemoryHistory(roomId)).resolves.toEqual([]);

    const state: GroupMemoryStoreState = {
      version: 1,
      nextSequence: 2,
      lastConsolidatedSeq: 4,
      items: [
        {
          id: "COR-001",
          kind: "correction",
          status: "verified",
          summary: "Prefer atomic incremental memory updates",
          tags: ["memory"],
          helpfulCount: 2,
          harmfulCount: 0,
          authorType: "user",
          sourceSeqs: [3, 4],
          createdAt: timestamp,
          updatedAt: timestamp,
        },
      ],
      updatedAt: timestamp,
    };
    await store.writeGroupMemoryItems(roomId, state);
    const loaded = await store.readGroupMemoryItems(roomId);
    expect(loaded).toEqual(state);

    for (let version = 1; version <= GROUP_MEMORY_HISTORY_MAX_ENTRIES + 5; version++) {
      await store.appendGroupMemoryHistory(roomId, {
        version,
        action: "add_item",
        summary: `v${version}`,
        actorType: "user",
        createdAt: timestamp,
        snapshot: { notes: `notes-${version}`, itemsState: { ...state, version } },
      });
    }
    const bounded = await store.readGroupMemoryHistory(roomId);
    expect(bounded).toHaveLength(GROUP_MEMORY_HISTORY_MAX_ENTRIES);
    expect(bounded[0]?.version).toBe(6);
    expect(bounded.at(-1)?.version).toBe(GROUP_MEMORY_HISTORY_MAX_ENTRIES + 5);

    // Lightweight history index stores metadata only; snapshots live per-version and prune with retention.
    const historyFile = groupFile(`${roomId}.memory-history.jsonl`);
    const rawHistory = await readFile(historyFile, "utf8");
    expect(rawHistory).not.toContain('"snapshot"');
    await expect(
      readFile(groupFile(`${roomId}.memory-snapshots/v1.json`), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      store.readGroupMemoryHistorySnapshot(roomId, GROUP_MEMORY_HISTORY_MAX_ENTRIES + 5),
    ).resolves.toMatchObject({ notes: `notes-${GROUP_MEMORY_HISTORY_MAX_ENTRIES + 5}` });
    const summaries = await store.readGroupMemoryHistorySummaries(roomId, 2);
    expect(summaries.map((entry) => entry.version)).toEqual([
      GROUP_MEMORY_HISTORY_MAX_ENTRIES + 4,
      GROUP_MEMORY_HISTORY_MAX_ENTRIES + 5,
    ]);

    // Corrupt lines in history jsonl are ignored without losing valid snapshots.
    await writeFile(historyFile, `not-json\n${rawHistory}`, "utf8");
    const recovered = await store.readGroupMemoryHistory(roomId, 3);
    expect(recovered.map((entry) => entry.version)).toEqual([
      GROUP_MEMORY_HISTORY_MAX_ENTRIES + 3,
      GROUP_MEMORY_HISTORY_MAX_ENTRIES + 4,
      GROUP_MEMORY_HISTORY_MAX_ENTRIES + 5,
    ]);

    // Rollback intent persists and clears atomically.
    const intent = {
      restoredFromVersion: 6,
      targetVersion: 60,
      notes: "rolled back notes",
      itemsState: state,
      notesSha256: "a".repeat(64),
      itemsSha256: "b".repeat(64),
      createdAt: timestamp,
    };
    await store.writeGroupMemoryRollbackIntent(roomId, intent);
    await expect(store.readGroupMemoryRollbackIntent(roomId)).resolves.toEqual(intent);
    await store.writeGroupMemoryRollbackIntent(roomId, null);
    await expect(store.readGroupMemoryRollbackIntent(roomId)).resolves.toBeNull();

    // Corrupt .memory-items.json fails closed with GroupMemoryItemsCorruptError and can be quarantined.
    const itemsFile = groupFile(`${roomId}.memory-items.json`);
    await writeFile(itemsFile, '{"broken": true', "utf8");
    await expect(store.readGroupMemoryItems(roomId)).rejects.toBeInstanceOf(
      GroupMemoryItemsCorruptError,
    );
    const quarantinedPath = await store.quarantineCorruptGroupMemoryItems(roomId);
    expect(quarantinedPath).toBeTruthy();
    expect(await readFile(quarantinedPath!, "utf8")).toBe('{"broken": true');
    await expect(store.readGroupMemoryItems(roomId)).resolves.toBeNull();

    // Legacy inline snapshots inside .memory-history.jsonl are migrated to standalone snapshot files
    // (including repairing a corrupt pre-existing standalone file) with full notes + itemsState intact.
    const legacyRoom = await store.saveGroupRoom(sampleRoom({ title: "Legacy History Room" }));
    const legacyHistoryFile = groupFile(`${legacyRoom.roomId}.memory-history.jsonl`);
    const v1State: GroupMemoryStoreState = {
      ...state,
      version: 1,
      nextSequence: 2,
      items: [
        {
          ...state.items[0]!,
          id: "DEC-001",
          summary: "v1 legacy item only",
        },
      ],
    };
    const v2State: GroupMemoryStoreState = {
      ...state,
      version: 2,
      nextSequence: 3,
      items: [
        {
          ...state.items[0]!,
          id: "PAT-002",
          summary: "v2 different item",
        },
      ],
    };
    const legacyEntry = {
      version: 1,
      action: "add_item",
      summary: "legacy inline snapshot",
      actorType: "user",
      createdAt: timestamp,
      snapshot: { notes: "legacy-notes-v1", itemsState: v1State },
    };
    await writeFile(legacyHistoryFile, `${JSON.stringify(legacyEntry)}\n`, "utf8");
    // Pre-create a corrupt standalone v1.json: reading v1 before migration must fall back to the
    // inline snapshot, and subsequent append must validate and repair v1.json from inline.
    const legacySnapshotsDir = groupFile(`${legacyRoom.roomId}.memory-snapshots`);
    await mkdir(legacySnapshotsDir, { recursive: true });
    await writeFile(path.join(legacySnapshotsDir, "v1.json"), "{corrupt-v1", "utf8");
    await expect(store.readGroupMemoryHistorySnapshot(legacyRoom.roomId, 1)).resolves.toEqual(
      legacyEntry.snapshot,
    );
    await store.appendGroupMemoryHistory(legacyRoom.roomId, {
      version: 2,
      action: "update_notes",
      summary: "v2 after migration",
      actorType: "user",
      createdAt: timestamp,
      snapshot: { notes: "migrated-notes-v2", itemsState: v2State },
    });
    expect(await readFile(legacyHistoryFile, "utf8")).not.toContain('"snapshot"');
    await expect(store.readGroupMemoryHistorySnapshot(legacyRoom.roomId, 1)).resolves.toEqual(
      legacyEntry.snapshot,
    );
    await expect(store.readGroupMemoryHistorySnapshot(legacyRoom.roomId, 2)).resolves.toEqual({
      notes: "migrated-notes-v2",
      itemsState: v2State,
    });

    // If a standalone path for a legacy inline snapshot is unreadable (e.g. EISDIR), appending a
    // newer snapshot must retain the inline copy in the index and succeed without stalling.
    const unreadableRoom = await store.saveGroupRoom(sampleRoom({ title: "Unreadable Snap Room" }));
    const unreadableHistoryFile = groupFile(`${unreadableRoom.roomId}.memory-history.jsonl`);
    const unreadableSnapsDir = groupFile(`${unreadableRoom.roomId}.memory-snapshots`);
    await mkdir(path.join(unreadableSnapsDir, "v1.json"), { recursive: true });
    await writeFile(unreadableHistoryFile, `${JSON.stringify(legacyEntry)}\n`, "utf8");
    await store.appendGroupMemoryHistory(unreadableRoom.roomId, {
      version: 2,
      action: "update_notes",
      summary: "v2 succeeds despite unreadable v1.json",
      actorType: "user",
      createdAt: timestamp,
      snapshot: { notes: "v2-notes", itemsState: v2State },
    });
    await expect(store.readGroupMemoryHistorySnapshot(unreadableRoom.roomId, 1)).resolves.toEqual(
      legacyEntry.snapshot,
    );
    await expect(store.readGroupMemoryHistorySnapshot(unreadableRoom.roomId, 2)).resolves.toEqual({
      notes: "v2-notes",
      itemsState: v2State,
    });
    expect(await store.deleteGroupRoom(unreadableRoom.roomId)).toBe(true);

    // Deleting the room prunes all companion artifacts.
    expect(await store.deleteGroupRoom(legacyRoom.roomId)).toBe(true);
    await store.writeGroupMemoryItems(roomId, state);
    await store.writeGroupMemoryRollbackIntent(roomId, intent);
    expect(await store.deleteGroupRoom(roomId)).toBe(true);
    await expect(readFile(itemsFile)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(historyFile)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      readFile(groupFile(`${roomId}.memory-rollback-intent.json`)),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      readFile(
        groupFile(`${roomId}.memory-snapshots/v${GROUP_MEMORY_HISTORY_MAX_ENTRIES + 5}.json`),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});
