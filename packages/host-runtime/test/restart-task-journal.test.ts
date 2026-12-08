import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, uptime } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  GROUPS_CREATE_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_STOP_METHOD,
  GROUP_NO_REPLY_MARKER,
  formatGroupMemberMentionLink,
  groupRoomSchema,
  groupsCreateResultSchema,
  harnessIdSchema,
  hostThreadIdSchema,
  hostTurnIdSchema,
  parseThreadWatchNotice,
  type GroupMessage,
  type GroupRoom,
  type JsonObject,
} from "@codexhost/shared-contracts";
import {
  FakeHarnessAdapter,
  FakeHarnessSession,
  type HostThreadSnapshot,
  type TurnStartCommand,
} from "@codexhost/harness-adapter/testing";
import { MappingStore } from "@codexhost/mapping-store";
import { afterEach, describe, expect, it, vi } from "vitest";

import { DelegationControlRegistry } from "../src/delegation-control-registry.js";
import {
  DelegationControlError,
  type DelegationThreadSnapshot,
  type ThreadSendInput,
} from "../src/delegation-types.js";
import { DelegationWatchService } from "../src/delegation-watch.js";
import type { DelegationWatchStore, PersistedWatch } from "../src/delegation-watch-store.js";
import { GroupRoomHost, type GroupRoomStore } from "../src/group-room-host.js";
import type { NewGroupThread } from "../src/group-room-members.js";
import { OfficialRuntimeScope } from "../src/codex-runtime/official-runtime-scope.js";
import { SharedThreadBridge } from "../src/shared-thread-bridge.js";
import { SharedThreadOwner } from "../src/shared-thread-owner.js";
import {
  FileRestartTaskJournalStore,
  GROUP_RESTART_CONTINUATION_NOTE,
  RESTART_CONTINUATION_PROMPT,
  RestartTaskJournal,
  defaultRestartTaskJournalDirectory,
  groupFlightRecordId,
  groupPendingRecordId,
  groupResumePendingRecordId,
  standaloneFlightRecordId,
  standaloneQueuedRecordId,
  type GroupFlightRecord,
  type RestartTaskJournalStore,
  type RestartTaskRecord,
} from "../src/restart-task-journal.js";
import {
  closeFixture,
  createFixture,
  messageParams,
  requestId,
  startExternalThread,
  startPiThread,
  startPiTurn,
  stopFixture,
  writeRequest,
} from "./app-server-host-fixture.js";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) {
    await cleanup();
  }
});

function tempDirectory(prefix = "codexhost-restart-journal-"): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  cleanups.push(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function memoryJournalStore(): RestartTaskJournalStore & {
  records: Map<string, RestartTaskRecord>;
} {
  const records = new Map<string, RestartTaskRecord>();
  return {
    records,
    adopt: async (filter) => {
      const adopted: RestartTaskRecord[] = [];
      for (const record of records.values()) {
        if (!filter || filter(record)) adopted.push(structuredClone(record));
      }
      return adopted;
    },
    save: async (record) => {
      records.set(record.id, structuredClone(record));
    },
    remove: async (id) => {
      records.delete(id);
    },
    hasGroupFlightForThread: async (threadId) => {
      for (const record of records.values()) {
        if (record.kind === "group-flight" && record.threadId === threadId) return true;
      }
      return false;
    },
  };
}

function memoryWatchStore(): DelegationWatchStore & { records: Map<string, PersistedWatch> } {
  const records = new Map<string, PersistedWatch>();
  return {
    records,
    adopt: async () => [...records.values()].map((record) => structuredClone(record)),
    save: async (watch) => {
      records.set(watch.id, structuredClone(watch));
    },
    remove: async (id) => {
      records.delete(id);
    },
    hasGroupFlightForThread: async (threadId) => {
      for (const record of records.values()) {
        if (record.kind === "group-flight" && record.threadId === threadId) return true;
      }
      return false;
    },
  };
}

/**
 * Wraps a FakeHarnessAdapter so that resuming a closed session after Host restart
 * returns a fresh open FakeHarnessSession retaining the prior snapshot.
 */
function createRestartablePiAdapter() {
  const adapter = new FakeHarnessAdapter(harnessIdSchema.parse("pi"));
  const snapshots = new Map<string, HostThreadSnapshot>();
  const reopenedSessions: Array<{
    session: FakeHarnessSession;
    startedTurns: TurnStartCommand[];
  }> = [];
  const realOpen = adapter.open.bind(adapter);
  const openSpy = vi.spyOn(adapter, "open").mockImplementation(async (input) => {
    if (input.kind !== "resume") {
      return realOpen(input);
    }
    const nativeId = input.nativeRef.nativeSessionId;
    const savedSnapshot = snapshots.get(nativeId);
    const result = await realOpen(input);
    let existingSnapshot: HostThreadSnapshot | undefined = savedSnapshot;
    if (result.ok && !existingSnapshot) {
      existingSnapshot = (result.value as FakeHarnessSession).persistedSnapshot();
    }
    if (!result.ok && !existingSnapshot) {
      return result;
    }
    const fresh = new FakeHarnessSession(
      adapter.harnessId,
      adapter.catalog,
      undefined,
      input.nativeRef,
      existingSnapshot,
    );
    const startedTurns: TurnStartCommand[] = [];
    const realExecute = fresh.execute.bind(fresh);
    vi.spyOn(fresh, "execute").mockImplementation(async (command) => {
      if (command.type === "turn.start") startedTurns.push(command);
      return realExecute(command);
    });
    reopenedSessions.push({ session: fresh, startedTurns });
    return { ok: true, value: fresh };
  });
  return {
    adapter,
    openSpy,
    reopenedSessions,
    setSnapshot(nativeSessionId: string, snapshot: HostThreadSnapshot) {
      snapshots.set(nativeSessionId, structuredClone(snapshot));
    },
  };
}

function journalFiles(journalDir: string): string[] {
  return existsSync(journalDir) ? readdirSync(journalDir) : [];
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 4_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

describe("RestartTaskJournal and FileRestartTaskJournalStore", () => {
  it("writes records atomically, adopts orphan records from exited processes, skips live owners, and quarantines invalid files", async () => {
    const dataDir = tempDirectory();
    const dir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const diagnostics: unknown[] = [];
    const store = new FileRestartTaskJournalStore(dir, (err) => diagnostics.push(err));

    const sfId = standaloneFlightRecordId("thread-1");
    const sqId = standaloneQueuedRecordId("thread-1", "item-1");
    const gfId = groupFlightRecordId("room-1", "member-1");
    const gpId = groupPendingRecordId("room-1", "member-2");

    await store.save({
      id: sfId,
      kind: "standalone-flight",
      threadId: "thread-1",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/work",
      turnId: "turn-1",
      startedAtMs: 1_000,
      resumeAttemptCount: 0,
    });
    await store.save({
      id: sqId,
      kind: "standalone-queued",
      threadId: "thread-1",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/work",
      input: [{ type: "text", text: "queued msg" }],
      queueItemId: "item-1",
      enqueuedAtMs: 1_100,
    });

    // Owned by live process -> must NOT be adopted by another store in the same boot window.
    expect(await store.adopt()).toEqual([]);

    // Write orphan records owned by a dead pid (or past boot).
    writeFileSync(
      path.join(dir, `${gfId}.json`),
      JSON.stringify({
        formatVersion: 1,
        owner: { pid: 999_999_999, boot: 1 },
        record: {
          id: gfId,
          kind: "group-flight",
          roomId: "room-1",
          memberId: "member-1",
          threadId: "thread-2",
          harnessId: "codex",
          turnId: "turn-g",
          previousDeliveredSeq: 3,
          wake: { roomId: "room-1", memberId: "member-1", epoch: 1, hop: 0, relayGeneration: 0 },
          startedAtMs: 2_000,
          resumeAttemptCount: 0,
        },
      }),
    );
    writeFileSync(
      path.join(dir, `${gpId}.json`),
      JSON.stringify({
        formatVersion: 1,
        owner: { pid: 999_999_999, boot: 1 },
        record: {
          id: gpId,
          kind: "group-pending",
          roomId: "room-1",
          memberId: "member-2",
          wake: { roomId: "room-1", memberId: "member-2", epoch: 1, hop: 1, relayGeneration: 2 },
          enqueuedAtMs: 2_100,
        },
      }),
    );
    writeFileSync(path.join(dir, "corrupt.json"), "{invalid json");

    const adopted = await store.adopt();
    expect(adopted.map((r) => r.id).sort()).toEqual([gfId, gpId].sort());
    expect(diagnostics).toHaveLength(1);
    const files = readdirSync(dir);
    expect(
      files.some((name) => name.startsWith("corrupt.json.") && name.endsWith(".invalid")),
    ).toBe(true);
    // Adopted files are rewritten with current owner.
    const adoptedFile = JSON.parse(readFileSync(path.join(dir, `${gfId}.json`), "utf8"));
    expect(adoptedFile.owner.pid).toBe(process.pid);
  });

  it("enforces the 30-minute window, max 1 resume attempt, and waitingForInteraction guards while preserving disk records on close()", async () => {
    let nowMs = 1_000_000;
    const store = memoryJournalStore();
    const writer = new RestartTaskJournal({ store, now: () => nowMs });

    writer.recordStandaloneFlight({
      threadId: "t-fresh",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/work",
      turnId: "turn-fresh",
      startedAtMs: nowMs - 60_000,
      resumeAttemptCount: 0,
    });
    writer.recordStandaloneFlight({
      threadId: "t-stale",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/work",
      turnId: "turn-stale",
      startedAtMs: nowMs - 31 * 60_000,
      resumeAttemptCount: 0,
    });
    writer.recordStandaloneFlight({
      threadId: "t-maxed",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/work",
      turnId: "turn-maxed",
      startedAtMs: nowMs - 1_000,
      resumeAttemptCount: 1,
    });
    writer.recordStandaloneFlight({
      threadId: "t-waiting",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/work",
      turnId: "turn-waiting",
      startedAtMs: nowMs - 1_000,
      resumeAttemptCount: 0,
    });
    writer.setWaitingForInteraction("t-waiting", true);
    writer.syncStandaloneQueue({
      threadId: "t-stale-q",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/work",
      paused: false,
      items: [
        {
          id: "q-old",
          clientUserMessageId: "c-old",
          input: [{ type: "text", text: "old" }],
          presentationInput: null,
          sourceHostId: null,
        },
      ],
    });
    await writer.flush();
    // close() must NOT delete records from disk!
    writer.close();
    expect(store.records.size).toBe(5);

    // Advance time by 35 minutes for the stale queue test? No, move nowMs only slightly for fresh, or test stale queue separately:
    // Actually move q-old enqueuedAtMs backward on store directly to test stale queue cleanup.
    const sq = store.records.get(standaloneQueuedRecordId("t-stale-q", "q-old"))!;
    if (sq.kind === "standalone-queued") sq.enqueuedAtMs = nowMs - 31 * 60_000;

    const reader = new RestartTaskJournal({ store, now: () => nowMs });
    const adopted = await reader.adopt();
    await reader.flush();

    expect(adopted.standaloneFlights.map((r) => r.threadId)).toEqual(["t-fresh"]);
    expect(adopted.standaloneQueued).toEqual([]);
    expect(reader.isResuming("t-fresh")).toBe(true);
    expect(reader.isResuming("t-stale")).toBe(false);
    expect(reader.isResuming("t-maxed")).toBe(false);
    expect(reader.isResuming("t-waiting")).toBe(false);
    // Skipped records were cleaned from store.
    expect([...store.records.keys()]).toEqual([standaloneFlightRecordId("t-fresh")]);
    reader.close();
  });
});

describe("GroupRoomHost restart recovery", () => {
  function createInMemoryGroupStore(initialRooms: GroupRoom[] = []): GroupRoomStore {
    const rooms = new Map(initialRooms.map((r) => [r.roomId, structuredClone(r)]));
    const messages = new Map<string, GroupMessage[]>();
    const memory = new Map<string, string>();
    return {
      listGroupRooms: async () => [...rooms.values()].map((r) => structuredClone(r)),
      getGroupRoom: async (roomId) => {
        const room = rooms.get(roomId);
        return room ? structuredClone(room) : null;
      },
      saveGroupRoom: async (room) => {
        const saved = structuredClone(room);
        rooms.set(room.roomId, saved);
        return structuredClone(saved);
      },
      deleteGroupRoom: async (roomId) => {
        const deleted = rooms.delete(roomId);
        messages.delete(roomId);
        memory.delete(roomId);
        return deleted;
      },
      appendGroupMessage: async (msg) => {
        const list = messages.get(msg.roomId) ?? [];
        list.push(structuredClone(msg));
        messages.set(msg.roomId, list);
        return structuredClone(msg);
      },
      readGroupMessages: async (roomId, options = {}) => {
        const all = messages.get(roomId) ?? [];
        const filtered = all.filter((m) => {
          if (options.fromSeq !== undefined && m.seq < options.fromSeq) return false;
          if (options.toSeq !== undefined && m.seq > options.toSeq) return false;
          if (options.beforeSeq !== undefined && m.seq >= options.beforeSeq) return false;
          return true;
        });
        const limited = options.limit !== undefined ? filtered.slice(-options.limit) : filtered;
        return { messages: limited.map((m) => structuredClone(m)), hasMore: false };
      },
      readGroupMemory: async (roomId) => memory.get(roomId) ?? "",
      writeGroupMemory: async (roomId, content) => {
        memory.set(roomId, content);
      },
    };
  }

  it("deduplicates already-published group-flight, replays completed-on-disk reply, ignores [[NO_REPLY]], and resumes interrupted group-flight with system notice + pending wake", async () => {
    const store = createInMemoryGroupStore();
    const journalStore = memoryJournalStore();
    const journal = new RestartTaskJournal({ store: journalStore });

    const room: GroupRoom = {
      roomId: "room-1",
      title: "Recovery Room",
      defaultCwd: "/synthetic",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 10,
      lastSeq: 4,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 1,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
      members: [
        {
          memberId: "m-published",
          threadId: "th-published",
          harnessId: "pi",
          handle: "pub",
          displayName: "PublishedBot",
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 2,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
        {
          memberId: "m-replay",
          threadId: "th-replay",
          harnessId: "pi",
          handle: "rep",
          displayName: "ReplayBot",
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 2,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
        {
          memberId: "m-noreply",
          threadId: "th-noreply",
          harnessId: "pi",
          handle: "nor",
          displayName: "NoReplyBot",
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 2,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
        {
          memberId: "m-resume",
          threadId: "th-resume",
          harnessId: "pi",
          handle: "res",
          displayName: "ResumeBot",
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 2,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
        {
          memberId: "m-pending",
          threadId: "th-pending",
          harnessId: "pi",
          handle: "pen",
          displayName: "PendingBot",
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 1,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
      ],
    };
    await store.saveGroupRoom(room);
    await store.appendGroupMessage({
      roomId: "room-1",
      seq: 1,
      messageId: "msg-1",
      senderType: "user",
      content: "start",
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:00.000Z",
    });
    await store.appendGroupMessage({
      roomId: "room-1",
      seq: 2,
      messageId: "msg-2",
      senderType: "user",
      content: "please proceed",
      mentionedMemberIds: ["m-published", "m-replay", "m-noreply", "m-resume", "m-pending"],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:01.000Z",
    });
    // m-published already posted its message for turn-pub before restart!
    await store.appendGroupMessage({
      roomId: "room-1",
      seq: 3,
      messageId: "msg-3",
      senderType: "agent",
      senderMemberId: "m-published",
      senderThreadId: "th-published",
      sourceTurnId: "turn-pub",
      content: "already delivered",
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:02.000Z",
    });

    const nowMs = Date.now();
    await journalStore.save({
      id: groupFlightRecordId("room-1", "m-published"),
      kind: "group-flight",
      roomId: "room-1",
      memberId: "m-published",
      threadId: "th-published",
      harnessId: "pi",
      turnId: "turn-pub",
      previousDeliveredSeq: 2,
      wake: { roomId: "room-1", memberId: "m-published", epoch: 1, hop: 0, relayGeneration: 0 },
      startedAtMs: nowMs,
      resumeAttemptCount: 0,
    });
    await journalStore.save({
      id: groupFlightRecordId("room-1", "m-replay"),
      kind: "group-flight",
      roomId: "room-1",
      memberId: "m-replay",
      threadId: "th-replay",
      harnessId: "pi",
      turnId: "turn-replay",
      previousDeliveredSeq: 2,
      wake: { roomId: "room-1", memberId: "m-replay", epoch: 1, hop: 0, relayGeneration: 0 },
      startedAtMs: nowMs,
      resumeAttemptCount: 0,
    });
    await journalStore.save({
      id: groupFlightRecordId("room-1", "m-noreply"),
      kind: "group-flight",
      roomId: "room-1",
      memberId: "m-noreply",
      threadId: "th-noreply",
      harnessId: "pi",
      turnId: "turn-noreply",
      previousDeliveredSeq: 2,
      wake: { roomId: "room-1", memberId: "m-noreply", epoch: 1, hop: 0, relayGeneration: 0 },
      startedAtMs: nowMs,
      resumeAttemptCount: 0,
    });
    await journalStore.save({
      id: groupFlightRecordId("room-1", "m-resume"),
      kind: "group-flight",
      roomId: "room-1",
      memberId: "m-resume",
      threadId: "th-resume",
      harnessId: "pi",
      turnId: "turn-resume",
      previousDeliveredSeq: 2,
      wake: { roomId: "room-1", memberId: "m-resume", epoch: 1, hop: 0, relayGeneration: 0 },
      startedAtMs: nowMs,
      resumeAttemptCount: 0,
    });
    await journalStore.save({
      id: groupPendingRecordId("room-1", "m-pending"),
      kind: "group-pending",
      roomId: "room-1",
      memberId: "m-pending",
      wake: {
        roomId: "room-1",
        memberId: "m-pending",
        epoch: 1,
        hop: 1,
        relayGeneration: 5,
        triggerSeq: 2,
      },
      enqueuedAtMs: nowMs,
    });

    const startedTurns: Array<{ threadId: string; context: string; turnId: string }> = [];
    const resumedEvents: string[] = [];
    let host!: GroupRoomHost;
    host = new GroupRoomHost({
      store,
      getRole: async () => null,
      getThread: async () => null,
      createThread: async (_input: NewGroupThread) => {
        throw new Error("unused");
      },
      startTurn: async (threadId, context, claimWake) => {
        if (!claimWake()) return null;
        const turnId = `new-turn-${threadId}`;
        startedTurns.push({ threadId, context, turnId });
        return turnId;
      },
      activeTurn: () => null,
      restartJournal: journal,
      inspectTurnOutcome: async (threadId) => {
        if (threadId === "th-replay") {
          return { status: "completed", finalText: "replayed final answer" };
        }
        if (threadId === "th-noreply") {
          return { status: "completed", finalText: GROUP_NO_REPLY_MARKER };
        }
        if (threadId === "th-resume") {
          return { status: "interrupted" };
        }
        return { status: "unknown" };
      },
      onRestartResumed: (threadId) => {
        resumedEvents.push(threadId);
      },
      changed: () => undefined,
      diagnose: (error) => {
        throw error instanceof Error ? error : new Error(String(error));
      },
    });

    const adopted = await journal.adopt();
    await host.recoverRestartedTasks(adopted);
    await waitUntil(() => startedTurns.length === 2);

    // Only th-resume and th-pending should start model turns!
    expect(startedTurns.map((t) => t.threadId).sort()).toEqual(["th-pending", "th-resume"]);
    const resumeTurn = startedTurns.find((t) => t.threadId === "th-resume")!;
    expect(resumeTurn.context).toContain(GROUP_RESTART_CONTINUATION_NOTE);

    // Check resumeAttemptCount on the newly persisted group-flight for m-resume is 1!
    await journal.flush();
    const resumeFlightOnDisk = journalStore.records.get(groupFlightRecordId("room-1", "m-resume"));
    expect(resumeFlightOnDisk).toMatchObject({
      kind: "group-flight",
      resumeAttemptCount: 1,
      turnId: "new-turn-th-resume",
    });

    // Complete both new turns -> replies posted to room timeline.
    host.turnCompleted("th-resume", "new-turn-th-resume", () => "resumed work done");
    host.turnCompleted("th-pending", "new-turn-th-pending", () => "pending work done");
    await waitUntil(async () => (await store.readGroupMessages("room-1")).messages.length === 7);

    const timeline = (await store.readGroupMessages("room-1")).messages;
    expect(timeline.map((m) => [m.senderType, m.senderMemberId, m.content])).toEqual([
      ["user", undefined, "start"],
      ["user", undefined, "please proceed"],
      ["agent", "m-published", "already delivered"],
      ["agent", "m-replay", "replayed final answer"],
      ["system", undefined, "ResumeBot resuming after host restart..."],
      ["agent", "m-resume", "resumed work done"],
      ["agent", "m-pending", "pending work done"],
    ]);
    expect(resumedEvents.sort()).toEqual(["th-noreply", "th-published", "th-replay", "th-resume"]);
    expect(journal.isResuming("th-resume")).toBe(false);
    host.close();
  });

  it("settles group-flight records before draining group-pending records for the same member", async () => {
    const store = createInMemoryGroupStore();
    const roomId = "room-p1-2";
    const memberId = "member-1";
    const threadId = "thread-p1-2";
    await store.saveGroupRoom({
      roomId,
      title: "P1-2 Room",
      defaultCwd: "/synthetic",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 10,
      lastSeq: 2,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 1,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
      members: [
        {
          memberId,
          handle: "alpha",
          displayName: "Alpha",
          harnessId: "pi",
          threadId,
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 1,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
      ],
    });
    await store.appendGroupMessage({
      roomId,
      seq: 1,
      messageId: "m1",
      senderType: "user",
      content: "first task",
      mentionedMemberIds: [memberId],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:00.000Z",
    });
    await store.appendGroupMessage({
      roomId,
      seq: 2,
      messageId: "m2",
      senderType: "user",
      content: "queued follow-up",
      mentionedMemberIds: [memberId],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:01.000Z",
    });

    const journalStore = memoryJournalStore();
    const gfId = groupFlightRecordId(roomId, memberId);
    const gpId = groupPendingRecordId(roomId, memberId);
    await journalStore.save({
      id: gfId,
      kind: "group-flight",
      roomId,
      memberId,
      threadId,
      harnessId: "pi",
      turnId: "turn-old",
      previousDeliveredSeq: 0,
      wake: { roomId, memberId, epoch: 1, hop: 0, relayGeneration: 0, triggerSeq: 1 },
      startedAtMs: Date.now() - 2_000,
      resumeAttemptCount: 0,
    });
    await journalStore.save({
      id: gpId,
      kind: "group-pending",
      roomId,
      memberId,
      wake: { roomId, memberId, epoch: 1, hop: 0, relayGeneration: 0, triggerSeq: 2 },
      enqueuedAtMs: Date.now() - 1_000,
    });

    const journal = new RestartTaskJournal({ store: journalStore });
    const adopted = await journal.adopt();

    const startedTurns: Array<{ context: string; turnId: string }> = [];
    const inspectionGate = Promise.withResolvers<{ status: "unknown" }>();
    let turnIndex = 0;

    const groupHost = new GroupRoomHost({
      store,
      environment: { CODEXHOST_DATA_DIR: "/synthetic-data" },
      getRole: async () => null,
      getThread: async () => ({ threadId, harnessId: "pi" }),
      createThread: async () => ({ threadId }),
      startTurn: async (_tid, context, claimWake) => {
        if (!claimWake()) return null;
        const turnId = `turn-recovered-${++turnIndex}`;
        startedTurns.push({ context, turnId });
        return turnId;
      },
      activeTurn: () => null,
      restartJournal: journal,
      inspectTurnOutcome: () => inspectionGate.promise,
      changed: () => undefined,
      diagnose: () => undefined,
    });
    cleanups.push(() => groupHost.close());

    const recoveryPromise = groupHost.recoverRestartedTasks({
      groupFlights: adopted.groupFlights,
      groupPending: adopted.groupPending,
    });

    // While flight outcome inspection is still pending, group-pending must NOT drain first.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(startedTurns).toHaveLength(0);

    inspectionGate.resolve({ status: "unknown" });
    await recoveryPromise;

    await waitUntil(() => startedTurns.length === 1);
    await journal.flush();
    expect(startedTurns[0]!.context).toContain(GROUP_RESTART_CONTINUATION_NOTE);
    // Resuming the interrupted flight must NOT sweep in the later queued follow-up message.
    expect(startedTurns[0]!.context).not.toContain("queued follow-up");
    const roomDuringResume = await store.getGroupRoom(roomId);
    expect(roomDuringResume?.members[0]?.lastDeliveredSeq).toBe(1);
    // The new group-flight written by #drain must NOT be deleted by #recoverGroupFlight.
    const activeFlight = journalStore.records.get(gfId);
    expect(activeFlight).toMatchObject({
      kind: "group-flight",
      turnId: "turn-recovered-1",
    });

    // Completing the resumed flight then drains the queued follow-up as a separate turn.
    groupHost.turnCompleted(threadId, "turn-recovered-1", () => "first task done");
    await waitUntil(() => startedTurns.length === 2);
    expect(startedTurns[1]!.context).toContain("queued follow-up");
    expect(startedTurns[1]!.context).not.toContain(GROUP_RESTART_CONTINUATION_NOTE);

    groupHost.turnCompleted(threadId, "turn-recovered-2", () => "follow-up done");
    await waitUntil(() => journalStore.records.size === 0);
  });

  it("isolates parallel restarting members so later messages for another member are not sent to everyone", async () => {
    const store = createInMemoryGroupStore();
    const roomId = "room-isolation";
    await store.saveGroupRoom({
      roomId,
      title: "Parallel Isolation Room",
      defaultCwd: "/synthetic",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 10,
      lastSeq: 3,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 3,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
      members: [
        {
          memberId: "m-a",
          handle: "alice",
          displayName: "Alice",
          harnessId: "pi",
          threadId: "th-a",
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 1,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
        {
          memberId: "m-b",
          handle: "bob",
          displayName: "Bob",
          harnessId: "pi",
          threadId: "th-b",
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 2,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
        {
          memberId: "m-c",
          handle: "carol",
          displayName: "Carol",
          harnessId: "pi",
          threadId: "th-c",
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 3,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
      ],
    });
    await store.appendGroupMessage({
      roomId,
      seq: 1,
      messageId: "msg-1",
      senderType: "user",
      content: "@Alice build frontend login form",
      mentionedMemberIds: ["m-a"],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:00.000Z",
    });
    await store.appendGroupMessage({
      roomId,
      seq: 2,
      messageId: "msg-2",
      senderType: "user",
      content: "@Bob build backend billing API",
      mentionedMemberIds: ["m-b"],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:01.000Z",
    });
    await store.appendGroupMessage({
      roomId,
      seq: 3,
      messageId: "msg-3",
      senderType: "user",
      content: "@Carol write database migration script",
      mentionedMemberIds: ["m-c"],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:02.000Z",
    });

    const journalStore = memoryJournalStore();
    const nowMs = Date.now();
    await journalStore.save({
      id: groupFlightRecordId(roomId, "m-a"),
      kind: "group-flight",
      roomId,
      memberId: "m-a",
      threadId: "th-a",
      harnessId: "pi",
      turnId: "turn-a",
      previousDeliveredSeq: 0,
      wake: { roomId, memberId: "m-a", epoch: 1, hop: 0, relayGeneration: 0, triggerSeq: 1 },
      startedAtMs: nowMs - 3_000,
      resumeAttemptCount: 0,
    });
    await journalStore.save({
      id: groupFlightRecordId(roomId, "m-b"),
      kind: "group-flight",
      roomId,
      memberId: "m-b",
      threadId: "th-b",
      harnessId: "pi",
      turnId: "turn-b",
      previousDeliveredSeq: 0,
      wake: { roomId, memberId: "m-b", epoch: 2, hop: 0, relayGeneration: 0, triggerSeq: 2 },
      startedAtMs: nowMs - 2_000,
      resumeAttemptCount: 0,
    });
    await journalStore.save({
      id: groupFlightRecordId(roomId, "m-c"),
      kind: "group-flight",
      roomId,
      memberId: "m-c",
      threadId: "th-c",
      harnessId: "pi",
      turnId: "turn-c",
      previousDeliveredSeq: 0,
      wake: { roomId, memberId: "m-c", epoch: 3, hop: 0, relayGeneration: 0, triggerSeq: 3 },
      startedAtMs: nowMs - 1_000,
      resumeAttemptCount: 0,
    });

    const journal = new RestartTaskJournal({ store: journalStore });
    const startedByThread = new Map<string, string>();
    const groupHost = new GroupRoomHost({
      store,
      getRole: async () => null,
      getThread: async () => null,
      createThread: async () => {
        throw new Error("unused");
      },
      startTurn: async (threadId, context, claimWake) => {
        if (!claimWake()) return null;
        startedByThread.set(threadId, context);
        return `resumed-${threadId}`;
      },
      activeTurn: () => null,
      restartJournal: journal,
      inspectTurnOutcome: async () => ({ status: "interrupted" }),
      changed: () => undefined,
      diagnose: (error) => {
        throw error instanceof Error ? error : new Error(String(error));
      },
    });
    cleanups.push(() => groupHost.close());

    const adopted = await journal.adopt();
    await groupHost.recoverRestartedTasks(adopted);
    await waitUntil(() => startedByThread.size === 3);

    const aliceCtx = startedByThread.get("th-a")!;
    const bobCtx = startedByThread.get("th-b")!;
    const carolCtx = startedByThread.get("th-c")!;

    for (const ctx of [aliceCtx, bobCtx, carolCtx]) {
      expect(ctx).toContain(GROUP_RESTART_CONTINUATION_NOTE);
      expect(ctx).toContain("<messages>\n</messages>");
    }
    expect(aliceCtx).not.toContain("backend billing API");
    expect(aliceCtx).not.toContain("database migration script");
    expect(bobCtx).not.toContain("database migration script");

    // Verify lastDeliveredSeq was NOT fast-forwarded past each member's own delivered seq.
    const savedRoom = await store.getGroupRoom(roomId);
    expect(savedRoom?.members.find((m) => m.memberId === "m-a")?.lastDeliveredSeq).toBe(1);
    expect(savedRoom?.members.find((m) => m.memberId === "m-b")?.lastDeliveredSeq).toBe(2);
    expect(savedRoom?.members.find((m) => m.memberId === "m-c")?.lastDeliveredSeq).toBe(3);
  });

  it("caps restart delivery at triggerSeq when Host crashed before lastDeliveredSeq was saved", async () => {
    const store = createInMemoryGroupStore();
    const roomId = "room-pre-save-crash";
    await store.saveGroupRoom({
      roomId,
      title: "Pre-Save Crash Room",
      defaultCwd: "/synthetic",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 10,
      lastSeq: 3,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 2,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
      members: [
        {
          memberId: "m-a",
          handle: "alice",
          displayName: "Alice",
          harnessId: "pi",
          threadId: "th-a",
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
        {
          memberId: "m-c",
          handle: "carol",
          displayName: "Carol",
          harnessId: "pi",
          threadId: "th-c",
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 3,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
      ],
    });
    await store.appendGroupMessage({
      roomId,
      seq: 1,
      messageId: "msg-1",
      senderType: "user",
      content: "shared kick-off context",
      mentionedMemberIds: [],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:00.000Z",
    });
    await store.appendGroupMessage({
      roomId,
      seq: 2,
      messageId: "msg-2",
      senderType: "user",
      content: "@Alice build frontend login form",
      mentionedMemberIds: ["m-a"],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:01.000Z",
    });
    await store.appendGroupMessage({
      roomId,
      seq: 3,
      messageId: "msg-3",
      senderType: "user",
      content: "@Carol write database migration script",
      mentionedMemberIds: ["m-c"],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:02.000Z",
    });

    const journalStore = memoryJournalStore();
    await journalStore.save({
      id: groupFlightRecordId(roomId, "m-a"),
      kind: "group-flight",
      roomId,
      memberId: "m-a",
      threadId: "th-a",
      harnessId: "pi",
      turnId: "turn-a",
      previousDeliveredSeq: 0,
      wake: { roomId, memberId: "m-a", epoch: 1, hop: 0, relayGeneration: 0, triggerSeq: 2 },
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 0,
    });

    const journal = new RestartTaskJournal({ store: journalStore });
    const startedContexts: string[] = [];
    const groupHost = new GroupRoomHost({
      store,
      getRole: async () => null,
      getThread: async () => null,
      createThread: async () => {
        throw new Error("unused");
      },
      startTurn: async (_threadId, context, claimWake) => {
        if (!claimWake()) return null;
        startedContexts.push(context);
        return "resumed-a";
      },
      activeTurn: () => null,
      restartJournal: journal,
      inspectTurnOutcome: async () => ({ status: "interrupted" }),
      changed: () => undefined,
      diagnose: (error) => {
        throw error instanceof Error ? error : new Error(String(error));
      },
    });
    cleanups.push(() => groupHost.close());

    const adopted = await journal.adopt();
    await groupHost.recoverRestartedTasks(adopted);
    await waitUntil(() => startedContexts.length === 1);

    expect(startedContexts[0]).toContain(GROUP_RESTART_CONTINUATION_NOTE);
    expect(startedContexts[0]).toContain("build frontend login form");
    expect(startedContexts[0]).not.toContain("database migration script");

    const savedRoom = await store.getGroupRoom(roomId);
    expect(savedRoom?.members.find((m) => m.memberId === "m-a")?.lastDeliveredSeq).toBe(2);
  });

  it("caps coalesced restart + pending wake at pending triggerSeq without leaking later messages", async () => {
    const store = createInMemoryGroupStore();
    const roomId = "room-coalesce-isolation";
    await store.saveGroupRoom({
      roomId,
      title: "Coalesce Isolation Room",
      defaultCwd: "/synthetic",
      unmentionedPolicy: "none",
      allowAgentMentions: true,
      maxAgentHops: 10,
      lastSeq: 4,
      rosterVersion: 1,
      memoryVersion: 0,
      humanEpoch: 3,
      relayPaused: false,
      pinned: false,
      createdAt: "2026-08-01T00:00:00.000Z",
      updatedAt: "2026-08-01T00:00:00.000Z",
      members: [
        {
          memberId: "m-a",
          handle: "alice",
          displayName: "Alice",
          harnessId: "pi",
          threadId: "th-a",
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 1,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
        {
          memberId: "m-c",
          handle: "carol",
          displayName: "Carol",
          harnessId: "pi",
          threadId: "th-c",
          status: "active",
          showInSidebar: true,
          lastDeliveredSeq: 4,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
      ],
    });
    await store.appendGroupMessage({
      roomId,
      seq: 1,
      messageId: "msg-1",
      senderType: "user",
      content: "@Alice original task",
      mentionedMemberIds: ["m-a"],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:00.000Z",
    });
    await store.appendGroupMessage({
      roomId,
      seq: 2,
      messageId: "msg-2",
      senderType: "user",
      content: "@Carol intermediate task",
      mentionedMemberIds: ["m-c"],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:01.000Z",
    });
    await store.appendGroupMessage({
      roomId,
      seq: 3,
      messageId: "msg-3",
      senderType: "user",
      content: "@Alice genuine pending follow-up",
      mentionedMemberIds: ["m-a"],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:02.000Z",
    });
    await store.appendGroupMessage({
      roomId,
      seq: 4,
      messageId: "msg-4",
      senderType: "user",
      content: "@Carol latest unrelated task",
      mentionedMemberIds: ["m-c"],
      hopCount: 0,
      createdAt: "2026-08-01T00:00:03.000Z",
    });

    const journalStore = memoryJournalStore();
    await journalStore.save({
      id: groupFlightRecordId(roomId, "m-a"),
      kind: "group-flight",
      roomId,
      memberId: "m-a",
      threadId: "th-a",
      harnessId: "pi",
      turnId: "turn-a",
      previousDeliveredSeq: 0,
      // Intentionally omit triggerSeq to also verify #keepWake preserves pending triggerSeq on merge.
      wake: { roomId, memberId: "m-a", epoch: 1, hop: 0, relayGeneration: 0 },
      startedAtMs: Date.now() - 2_000,
      resumeAttemptCount: 0,
    });
    await journalStore.save({
      id: groupPendingRecordId(roomId, "m-a"),
      kind: "group-pending",
      roomId,
      memberId: "m-a",
      wake: { roomId, memberId: "m-a", epoch: 1, hop: 1, relayGeneration: 0, triggerSeq: 3 },
      enqueuedAtMs: Date.now() - 1_000,
    });

    const journal = new RestartTaskJournal({ store: journalStore });
    const firstStartGate = Promise.withResolvers<void>();
    let startCalls = 0;
    const claimedContexts: string[] = [];
    const groupHost = new GroupRoomHost({
      store,
      getRole: async () => null,
      getThread: async () => null,
      createThread: async () => {
        throw new Error("unused");
      },
      startTurn: async (_threadId, context, claimWake) => {
        startCalls += 1;
        if (startCalls === 1) {
          // Delay first claim so group-pending coalesces into the pending resumedWake.
          await firstStartGate.promise;
        }
        if (!claimWake()) return null;
        claimedContexts.push(context);
        return `turn-${claimedContexts.length}`;
      },
      activeTurn: () => null,
      restartJournal: journal,
      inspectTurnOutcome: async () => ({ status: "interrupted" }),
      changed: () => undefined,
      diagnose: (error) => {
        throw error instanceof Error ? error : new Error(String(error));
      },
    });
    cleanups.push(() => groupHost.close());

    const adopted = await journal.adopt();
    const recovery = groupHost.recoverRestartedTasks(adopted);
    await waitUntil(() => startCalls === 1);
    await recovery;
    firstStartGate.resolve();

    await waitUntil(() => claimedContexts.length === 1);
    expect(claimedContexts[0]).toContain(GROUP_RESTART_CONTINUATION_NOTE);
    expect(claimedContexts[0]).toContain("genuine pending follow-up");
    expect(claimedContexts[0]).not.toContain("latest unrelated task");

    const savedRoom = await store.getGroupRoom(roomId);
    expect(savedRoom?.members.find((m) => m.memberId === "m-a")?.lastDeliveredSeq).toBe(3);
  });
});

describe("AppServerHost restart task continuity", () => {
  it("auto-resumes an interrupted 1:1 external Turn after restart and completes without looping on a second restart", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());
    const firstPi = createRestartablePiAdapter();
    const first = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", firstPi.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_001,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(first));

    const threadId = await startPiThread(first);
    const turnId = await startPiTurn(first, threadId);

    const session1 = firstPi.adapter.sessions[0]!;
    await waitUntil(() =>
      journalFiles(journalDir).includes(`${standaloneFlightRecordId(threadId)}.json`),
    );

    // Close first host cleanly while turn is still active -> record must stay on disk!
    first.host.close();
    await first.running;
    expect(readdirSync(journalDir)).toContain(`${standaloneFlightRecordId(threadId)}.json`);

    // Second Host boots on same directory with a new simulated process PID and resumes the interrupted Turn.
    const secondPi = createRestartablePiAdapter();
    secondPi.setSnapshot(session1.initialState.nativeRef.nativeSessionId, {
      turns: [
        {
          nativeTurnRef: {
            harnessId: "pi",
            nativeSessionId: session1.initialState.nativeRef.nativeSessionId,
            nativeTurnKey: "native-1",
            formatVersion: 1,
          },
          input: [{ type: "text", text: "Hello" }],
          items: [],
          outcome: { status: "cancelled" },
        },
      ],
    });
    const second = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", secondPi.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_002,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(second));

    await waitUntil(() => secondPi.reopenedSessions.length >= 1);
    const resumed = secondPi.reopenedSessions.at(-1)!;
    await waitUntil(() => resumed.startedTurns.length === 1);
    expect(resumed.startedTurns[0]?.input).toEqual([
      { type: "text", text: RESTART_CONTINUATION_PROMPT },
    ]);

    // Verify disk record now has resumeAttemptCount: 1 while running!
    await waitUntil(() => {
      try {
        const persisted = JSON.parse(
          readFileSync(path.join(journalDir, `${standaloneFlightRecordId(threadId)}.json`), "utf8"),
        );
        return persisted.record?.resumeAttemptCount === 1;
      } catch {
        return false;
      }
    });

    // If a second restart happens while the resumed turn is running, it must NOT loop!
    second.host.close();
    await second.running;
    const thirdPi = createRestartablePiAdapter();
    const third = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", thirdPi.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_003,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(third));
    await third.ready;
    await waitUntil(() => journalFiles(journalDir).length === 0);
    expect(thirdPi.reopenedSessions).toHaveLength(0);
    void turnId;
  });

  it("skips re-running a 1:1 external Turn that already completed on disk (Insurance 3)", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());
    const firstPi = createRestartablePiAdapter();
    const first = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", firstPi.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_011,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(first));

    const threadId = await startPiThread(first);
    const turnId = await startPiTurn(first, threadId);
    const session1 = firstPi.adapter.sessions[0]!;
    await waitUntil(() =>
      journalFiles(journalDir).includes(`${standaloneFlightRecordId(threadId)}.json`),
    );

    // Complete turn cleanly so MappingStore records the completed hostTurnId -> nativeTurnRef mapping.
    session1.appendText("All done");
    session1.succeedTurn();
    await first.collector.waitFor(
      (m) =>
        m.method === "turn/completed" &&
        (m.params as JsonObject | undefined)?.threadId === threadId,
    );
    const completedSnapshot = session1.persistedSnapshot();

    first.host.close();
    await first.running;

    // Simulate a last-millisecond crash right before standalone-flight was removed from disk.
    mkdirSync(journalDir, { recursive: true });
    writeFileSync(
      path.join(journalDir, `${standaloneFlightRecordId(threadId)}.json`),
      JSON.stringify({
        formatVersion: 1,
        owner: { pid: 999_011, boot },
        record: {
          id: standaloneFlightRecordId(threadId),
          kind: "standalone-flight",
          threadId,
          harnessId: "pi",
          isOfficial: false,
          cwd: "/synthetic",
          turnId,
          startedAtMs: Date.now() - 1_000,
          resumeAttemptCount: 0,
        },
      }),
    );

    const secondPi = createRestartablePiAdapter();
    secondPi.setSnapshot(session1.initialState.nativeRef.nativeSessionId, completedSnapshot);
    const second = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", secondPi.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_012,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(second));
    await second.ready;
    await waitUntil(() => journalFiles(journalDir).length === 0);
    for (const s of secondPi.reopenedSessions) {
      expect(s.startedTurns).toHaveLength(0);
    }
  });

  it("does NOT auto-resume after user turn/interrupt or while waitingForInteraction is true", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());
    const firstPi = createRestartablePiAdapter();
    const first = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", firstPi.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_021,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(first));

    // 1) Cancelled via turn/interrupt -> deleted from journal immediately.
    const interruptedThreadId = await startPiThread(first);
    const interruptedTurnId = await startPiTurn(first, interruptedThreadId);
    await waitUntil(() =>
      journalFiles(journalDir).includes(`${standaloneFlightRecordId(interruptedThreadId)}.json`),
    );

    writeRequest(first.desktopInput, {
      id: 99,
      method: "turn/interrupt",
      params: { threadId: interruptedThreadId, turnId: interruptedTurnId },
    });
    const interruptReply = await first.collector.waitFor((m) => requestId(m, 99));
    expect(interruptReply).not.toHaveProperty("error");
    await waitUntil(
      () =>
        !readdirSync(journalDir).includes(`${standaloneFlightRecordId(interruptedThreadId)}.json`),
    );

    // 2) Pending approval -> sets waitingForInteraction: true, skipped on restart.
    writeRequest(first.desktopInput, {
      id: 10,
      method: "thread/start",
      params: { model: "codexhost/pi-native", cwd: "/synthetic" },
    });
    const thread2Reply = await first.collector.waitFor((m) => requestId(m, 10));
    const approvalThreadId = String(((thread2Reply.result as JsonObject).thread as JsonObject).id);
    const session2 = firstPi.adapter.sessions.at(-1)!;
    session2.requestApprovalOnNextTurn("Run shell command", "rm -rf /tmp/demo");
    await startPiTurn(first, approvalThreadId, 12);

    const approvalPath = path.join(
      journalDir,
      `${standaloneFlightRecordId(approvalThreadId)}.json`,
    );
    await waitUntil(() => {
      try {
        const parsed = JSON.parse(readFileSync(approvalPath, "utf8"));
        return parsed.record.waitingForInteraction === true;
      } catch {
        return false;
      }
    });

    first.host.close();
    await first.running;

    const secondPi = createRestartablePiAdapter();
    const second = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", secondPi.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_022,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(second));
    await second.ready;
    await waitUntil(() => readdirSync(journalDir).length === 0);
    expect(secondPi.reopenedSessions).toHaveLength(0);
  });

  it("restores ExternalThreadQueue items across restart and delivers them automatically", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());
    const firstPi = createRestartablePiAdapter();
    const first = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", firstPi.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_031,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(first));

    const threadId = await startPiThread(first);
    const turnId = await startPiTurn(first, threadId);
    const session1 = firstPi.adapter.sessions[0]!;

    // Queue two follow-up messages while the first turn is running.
    const q1 = await first.host.handleClientRequest("thread/queue/add", {
      threadId,
      input: [{ type: "text", text: "queued one" }],
      clientUserMessageId: "client-q1",
    });
    expect(q1).not.toHaveProperty("error");
    const q2 = await first.host.handleClientRequest("thread/queue/add", {
      threadId,
      input: [{ type: "text", text: "queued two" }],
      clientUserMessageId: "client-q2",
    });
    expect(q2).not.toHaveProperty("error");

    await waitUntil(() => journalFiles(journalDir).length === 3); // 1 flight + 2 queued

    first.host.close();
    await first.running;

    const secondPi = createRestartablePiAdapter();
    secondPi.setSnapshot(session1.initialState.nativeRef.nativeSessionId, {
      turns: [],
    });
    const second = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", secondPi.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_032,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(second));

    // Resumed flight runs first; once it finishes, queued items 1 and 2 auto-drain in order!
    await waitUntil(() => secondPi.reopenedSessions.length >= 1);
    const resumed = secondPi.reopenedSessions.at(-1)!;
    await waitUntil(() => resumed.startedTurns.length === 1);
    expect(resumed.startedTurns[0]?.input).toEqual([
      { type: "text", text: RESTART_CONTINUATION_PROMPT },
    ]);
    resumed.session.appendText("resumed done");
    resumed.session.succeedTurn();

    await waitUntil(() => resumed.startedTurns.length === 2);
    expect(resumed.startedTurns[1]?.input).toEqual([{ type: "text", text: "queued one" }]);
    resumed.session.appendText("done 1");
    resumed.session.succeedTurn();

    await waitUntil(() => resumed.startedTurns.length === 3);
    expect(resumed.startedTurns[2]?.input).toEqual([{ type: "text", text: "queued two" }]);
    resumed.session.appendText("done 2");
    resumed.session.succeedTurn();

    await waitUntil(() => journalFiles(journalDir).length === 0);
    void turnId;
  });

  it("auto-resumes an interrupted official Codex Turn via thread/resume + turn/start once gate is ready", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    mkdirSync(journalDir, { recursive: true });

    // Seed an orphan official standalone-flight record from a prior dead process.
    const officialThreadId = "official-thread-1";
    const sfId = standaloneFlightRecordId(officialThreadId);
    writeFileSync(
      path.join(journalDir, `${sfId}.json`),
      JSON.stringify({
        formatVersion: 1,
        owner: { pid: 999_999_999, boot: 1 },
        record: {
          id: sfId,
          kind: "standalone-flight",
          threadId: officialThreadId,
          harnessId: "codex",
          isOfficial: true,
          cwd: "/synthetic",
          turnId: "official-turn-1",
          startedAtMs: Date.now() - 5_000,
          resumeAttemptCount: 0,
        },
      }),
    );

    const officialRequests: Array<{ method: string; params: JsonObject }> = [];
    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      createOfficialConnection: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const closed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        let buffer = "";
        stdin.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buffer.slice(0, nl)) as JsonObject;
            buffer = buffer.slice(nl + 1);
            if (typeof msg.method === "string" && "id" in msg) {
              const params = (msg.params ?? {}) as JsonObject;
              officialRequests.push({ method: msg.method, params });
              if (msg.method === "thread/read") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: {
                      thread: {
                        id: officialThreadId,
                        cwd: "/synthetic",
                        status: { type: "idle" },
                        turns: [{ id: "official-turn-1", status: "interrupted", items: [] }],
                      },
                    },
                  })}\n`,
                );
              } else if (msg.method === "thread/resume") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: {
                      thread: {
                        id: officialThreadId,
                        cwd: "/synthetic",
                        status: { type: "idle" },
                      },
                    },
                  })}\n`,
                );
              } else if (msg.method === "turn/start") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: { turn: { id: "official-turn-resumed", status: "inProgress" } },
                  })}\n`,
                );
                // Complete the resumed turn shortly after.
                setTimeout(() => {
                  stdout.write(
                    `${JSON.stringify({
                      method: "turn/completed",
                      params: {
                        threadId: officialThreadId,
                        turn: { id: "official-turn-resumed", status: "completed", items: [] },
                      },
                    })}\n`,
                  );
                }, 20);
              } else {
                stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
              }
            }
          }
        });
        const finish = () => {
          stdin.end();
          stdout.end();
          closed.resolve({ code: 0, signal: null });
        };
        return {
          stdin,
          stdout,
          stderr,
          closed: closed.promise,
          close: finish,
          stopProcess: async () => finish(),
        };
      },
    });
    cleanups.push(() => stopFixture(fixture));

    await waitUntil(() => officialRequests.some((r) => r.method === "turn/start"));
    expect(officialRequests.map((r) => r.method)).toEqual([
      "thread/read",
      "thread/resume",
      "turn/start",
    ]);
    const turnStartCall = officialRequests.find((r) => r.method === "turn/start")!;
    expect(turnStartCall.params).toMatchObject({
      threadId: officialThreadId,
      input: [{ type: "text", text: RESTART_CONTINUATION_PROMPT }],
    });
    await waitUntil(() => readdirSync(journalDir).length === 0);
  });

  it("does NOT double-account a group member turn as standalone-flight and clears group records on groups/stop", async () => {
    const dataDir = tempDirectory();
    const pi = createRestartablePiAdapter();
    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", pi.adapter]]),
    });
    cleanups.push(() => stopFixture(fixture));
    await fixture.ready;

    const createReply = await fixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "pi", handle: "alpha", displayName: "Alpha" }],
    });
    expect(createReply).not.toHaveProperty("error");
    const created = groupsCreateResultSchema.parse((createReply as { result: JsonObject }).result);
    const roomId = created.room.roomId;
    const memberId = created.room.members[0]!.memberId;
    const memberThreadId = created.room.members[0]!.threadId;

    const postReply = await fixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId,
      content: `${formatGroupMemberMentionLink("alpha", memberId)} run task`,
    });
    expect(postReply).not.toHaveProperty("error");

    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    await waitUntil(() =>
      journalFiles(journalDir).includes(`${groupFlightRecordId(roomId, memberId)}.json`),
    );
    // Must NEVER create a standalone-flight for the group member thread!
    expect(journalFiles(journalDir)).not.toContain(
      `${standaloneFlightRecordId(memberThreadId)}.json`,
    );

    // Calling groups/stop must immediately clear the group-flight record so restart won't resume it.
    await fixture.host.handleClientRequest(GROUPS_STOP_METHOD, { roomId });
    await waitUntil(() => journalFiles(journalDir).length === 0);
  });

  it("uses hasGroupFlightForThread to prevent double-accounting and double-resuming official group members across externalOnly and delegateCreates Hosts", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());

    // Live group-flight written by an externalOnly service host.
    const serviceJournal = new RestartTaskJournal({
      store: new FileRestartTaskJournalStore(journalDir, undefined, { pid: process.pid, boot }),
    });
    const officialThreadId = "official-group-member-1";
    serviceJournal.recordGroupFlight({
      roomId: "room-shared",
      memberId: "codex-member",
      threadId: officialThreadId,
      harnessId: "codex",
      turnId: "group-turn-1",
      previousDeliveredSeq: 0,
      wake: {
        roomId: "room-shared",
        memberId: "codex-member",
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
    });
    await serviceJournal.flush();

    // Seed a stale standalone-flight from a prior process.
    const sfId = standaloneFlightRecordId(officialThreadId);
    writeFileSync(
      path.join(journalDir, `${sfId}.json`),
      JSON.stringify({
        formatVersion: 1,
        owner: { pid: 999_999_998, boot: 1 },
        record: {
          id: sfId,
          kind: "standalone-flight",
          threadId: officialThreadId,
          harnessId: "codex",
          isOfficial: true,
          cwd: "/synthetic",
          turnId: "stale-standalone-turn",
          startedAtMs: Date.now() - 2_000,
          resumeAttemptCount: 0,
        },
      }),
    );

    const probeJournal = new RestartTaskJournal({
      store: new FileRestartTaskJournalStore(journalDir, undefined, { pid: process.pid, boot }),
    });
    await expect(probeJournal.hasGroupFlightForThread(officialThreadId)).resolves.toBe(true);

    const owner = new SharedThreadOwner();
    cleanups.push(() => owner.close());
    const bridge = new SharedThreadBridge({
      connect: async () => owner.connect(),
      delegateCreates: true,
      diagnose: () => undefined,
    });

    const sharedMappingStore = new MappingStore({ directory: dataDir });
    await sharedMappingStore.initialize();
    const proxyOfficialRequests: Array<{ method: string; params: JsonObject }> = [];
    let proxyOfficialStdout: PassThrough | undefined;
    const proxyFixture = createFixture({
      mappingStore: sharedMappingStore,
      closeMappingStoreOnExit: false,
      mappingStoreDirectory: dataDir,
      sharedThreads: bridge,
      createOfficialConnection: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        proxyOfficialStdout = stdout;
        const stderr = new PassThrough();
        const closed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        let buffer = "";
        stdin.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buffer.slice(0, nl)) as JsonObject;
            buffer = buffer.slice(nl + 1);
            if (typeof msg.method === "string" && "id" in msg) {
              proxyOfficialRequests.push({
                method: msg.method,
                params: (msg.params ?? {}) as JsonObject,
              });
              stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
            }
          }
        });
        const finish = () => {
          stdin.end();
          stdout.end();
          closed.resolve({ code: 0, signal: null });
        };
        return {
          stdin,
          stdout,
          stderr,
          closed: closed.promise,
          close: finish,
          stopProcess: async () => finish(),
        };
      },
    });
    cleanups.push(() => closeFixture(proxyFixture));
    await proxyFixture.ready;

    // delegateCreates proxy must NOT adopt sf-* (the externalOnly shared Host owns all recovery),
    // and observing turn/started on the shared official scope must NOT re-create sf-*.json.
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(journalFiles(journalDir)).toContain(`${sfId}.json`);
    expect(proxyOfficialRequests.some((r) => r.method === "turn/start")).toBe(false);

    proxyOfficialStdout!.write(
      `${JSON.stringify({
        method: "turn/started",
        params: {
          threadId: officialThreadId,
          turn: { id: "group-turn-2", status: "inProgress", items: [] },
        },
      })}\n`,
    );
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(journalFiles(journalDir)).toContain(
      `${groupFlightRecordId("room-shared", "codex-member")}.json`,
    );

    // An externalOnly Host adopts sf-*, sees gf-* via hasGroupFlightForThread, and drops sf-* without turn/start.
    const extRequests: Array<{ method: string; params: JsonObject }> = [];
    const extScope = new OfficialRuntimeScope({
      permanentHome: path.join(dataDir, ".codex"),
      diagnosticOutput: new PassThrough(),
      createBackend: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const connClosed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        const backendClosed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        let buffer = "";
        stdin.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buffer.slice(0, nl)) as JsonObject;
            buffer = buffer.slice(nl + 1);
            if (typeof msg.method === "string" && "id" in msg) {
              extRequests.push({
                method: msg.method,
                params: (msg.params ?? {}) as JsonObject,
              });
              stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
            }
          }
        });
        const finish = () => {
          stdin.end();
          stdout.end();
          connClosed.resolve({ code: 0, signal: null });
          backendClosed.resolve({ code: 0, signal: null });
        };
        return {
          closed: backendClosed.promise,
          start: async () => undefined,
          connect: async () => ({
            stdin,
            stdout,
            stderr,
            closed: connClosed.promise,
            close: finish,
          }),
          stop: async () => finish(),
        };
      },
    });
    const extFixture = createFixture({
      externalOnly: true,
      officialRuntimeScope: extScope,
      mappingStore: sharedMappingStore,
      closeMappingStoreOnExit: false,
      mappingStoreDirectory: dataDir,
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_091,
        boot,
      }),
    });
    cleanups.push(async () => {
      await closeFixture(extFixture);
      await extScope.close();
      await sharedMappingStore.close();
    });

    await waitUntil(() => !journalFiles(journalDir).includes(`${sfId}.json`));
    expect(extRequests.some((r) => r.method === "turn/start")).toBe(false);
    expect(journalFiles(journalDir)).toContain(
      `${groupFlightRecordId("room-shared", "codex-member")}.json`,
    );
  });

  it("lazily initializes official runtime and resumes an interrupted 1:1 official Codex Turn in externalOnly mode", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    mkdirSync(journalDir, { recursive: true });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());

    const officialThreadId = "official-ext-thread-1";
    const sfId = standaloneFlightRecordId(officialThreadId);
    writeFileSync(
      path.join(journalDir, `${sfId}.json`),
      JSON.stringify({
        formatVersion: 1,
        owner: { pid: 999_999_991, boot: 1 },
        record: {
          id: sfId,
          kind: "standalone-flight",
          threadId: officialThreadId,
          harnessId: "codex",
          isOfficial: true,
          cwd: "/synthetic",
          turnId: "official-turn-before",
          startedAtMs: Date.now() - 5_000,
          resumeAttemptCount: 0,
        },
      }),
    );

    const officialRequests: Array<{ method: string; params: JsonObject }> = [];
    let backendStartCount = 0;
    let officialStdout: PassThrough | undefined;
    const scope = new OfficialRuntimeScope({
      permanentHome: path.join(dataDir, ".codex"),
      diagnosticOutput: new PassThrough(),
      createBackend: () => {
        backendStartCount += 1;
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        officialStdout = stdout;
        const stderr = new PassThrough();
        const connClosed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        const backendClosed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        let buffer = "";
        stdin.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buffer.slice(0, nl)) as JsonObject;
            buffer = buffer.slice(nl + 1);
            if (typeof msg.method === "string" && "id" in msg) {
              const params = (msg.params ?? {}) as JsonObject;
              officialRequests.push({ method: msg.method, params });
              if (msg.method === "thread/read") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: {
                      thread: {
                        id: officialThreadId,
                        cwd: "/synthetic",
                        status: { type: "idle" },
                        turns: [{ id: "official-turn-before", status: "interrupted", items: [] }],
                      },
                    },
                  })}\n`,
                );
              } else if (msg.method === "thread/resume") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: {
                      thread: {
                        id: officialThreadId,
                        cwd: "/synthetic",
                        status: { type: "idle" },
                      },
                    },
                  })}\n`,
                );
              } else if (msg.method === "turn/start") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: { turn: { id: "official-turn-resumed", status: "inProgress" } },
                  })}\n`,
                );
              } else {
                stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
              }
            }
          }
        });
        const finish = () => {
          stdin.end();
          stdout.end();
          connClosed.resolve({ code: 0, signal: null });
          backendClosed.resolve({ code: 0, signal: null });
        };
        return {
          closed: backendClosed.promise,
          start: async () => undefined,
          connect: async () => ({
            stdin,
            stdout,
            stderr,
            closed: connClosed.promise,
            close: finish,
          }),
          stop: async () => finish(),
        };
      },
    });
    // Scope intentionally remains unstarted (deferred) before AppServerHost.run().
    expect(scope.gate.phase).toBe("unavailable");

    const mappingStore = new MappingStore({ directory: dataDir });
    await mappingStore.initialize();
    const fixture = createFixture({
      externalOnly: true,
      officialRuntimeScope: scope,
      mappingStore,
      mappingStoreDirectory: dataDir,
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_101,
        boot,
      }),
    });
    cleanups.push(async () => {
      await stopFixture(fixture);
      await scope.close();
    });

    const events: Array<{ type: string; threadId?: string; method?: string }> = [];
    const unsubscribeEvents = fixture.host.clientEvents.subscribe((event) => {
      events.push(event);
    });
    cleanups.push(unsubscribeEvents);

    await waitUntil(() => officialRequests.some((r) => r.method === "turn/start"));
    expect(backendStartCount).toBe(1);
    expect(officialRequests.map((r) => r.method)).toEqual([
      "initialize",
      "thread/read",
      "thread/resume",
      "turn/start",
    ]);
    expect(officialRequests.find((r) => r.method === "turn/start")?.params).toMatchObject({
      threadId: officialThreadId,
      input: [{ type: "text", text: RESTART_CONTINUATION_PROMPT }],
    });

    // Even if turn/started notification arrives after turn/start response, resumeAttemptCount must remain 1.
    officialStdout!.write(
      `${JSON.stringify({
        method: "turn/started",
        params: {
          threadId: officialThreadId,
          turn: { id: "official-turn-resumed", status: "inProgress" },
        },
      })}\n`,
    );
    await waitUntil(() => {
      try {
        const persisted = JSON.parse(readFileSync(path.join(journalDir, `${sfId}.json`), "utf8"));
        return (
          persisted.record?.resumeAttemptCount === 1 &&
          persisted.record?.turnId === "official-turn-resumed"
        );
      } catch {
        return false;
      }
    });
    expect(
      events.some(
        (event) =>
          event.type === "changed" &&
          event.threadId === officialThreadId &&
          event.method === "turn/start",
      ),
    ).toBe(true);

    // Completing the resumed turn clears the standalone-flight record.
    officialStdout!.write(
      `${JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: officialThreadId,
          turn: { id: "official-turn-resumed", status: "completed", items: [] },
        },
      })}\n`,
    );
    await waitUntil(() => journalFiles(journalDir).length === 0);
  });

  it("releases resuming state when lazy official initialization fails in externalOnly mode", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    mkdirSync(journalDir, { recursive: true });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());

    const officialThreadId = "official-ext-fail-thread";
    const sfId = standaloneFlightRecordId(officialThreadId);
    writeFileSync(
      path.join(journalDir, `${sfId}.json`),
      JSON.stringify({
        formatVersion: 1,
        owner: { pid: 999_999_992, boot: 1 },
        record: {
          id: sfId,
          kind: "standalone-flight",
          threadId: officialThreadId,
          harnessId: "codex",
          isOfficial: true,
          cwd: "/synthetic",
          turnId: "official-turn-fail",
          startedAtMs: Date.now() - 5_000,
          resumeAttemptCount: 0,
        },
      }),
    );

    const startEntered = Promise.withResolvers<void>();
    const allowStartFail = Promise.withResolvers<void>();
    const scope = new OfficialRuntimeScope({
      permanentHome: path.join(dataDir, ".codex"),
      diagnosticOutput: new PassThrough(),
      createBackend: () => {
        const closed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        return {
          closed: closed.promise,
          start: async () => {
            startEntered.resolve();
            await allowStartFail.promise;
            closed.resolve({ code: 1, signal: null });
            throw new Error("codex binary unavailable");
          },
          connect: async () => {
            throw new Error("unreachable");
          },
          stop: async () => {
            closed.resolve({ code: 1, signal: null });
          },
        };
      },
    });

    let delegationApi: { isRestartResuming?: (threadId: string) => boolean } | undefined;
    const mappingStore = new MappingStore({ directory: dataDir });
    await mappingStore.initialize();
    const fixture = createFixture({
      externalOnly: true,
      officialRuntimeScope: scope,
      mappingStore,
      mappingStoreDirectory: dataDir,
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_102,
        boot,
      }),
      onDelegationApi: (api) => {
        delegationApi = api;
        return undefined;
      },
    });
    cleanups.push(async () => {
      allowStartFail.resolve();
      await stopFixture(fixture);
      await scope.close();
    });

    await startEntered.promise;
    try {
      await waitUntil(() => delegationApi?.isRestartResuming?.(officialThreadId) === true);
    } finally {
      allowStartFail.resolve();
    }
    await waitUntil(() => delegationApi?.isRestartResuming?.(officialThreadId) === false);
    expect(existsSync(path.join(journalDir, `${sfId}.json`))).toBe(true);
  });

  it("does not adopt any restart records in delegateCreates proxy mode", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    mkdirSync(journalDir, { recursive: true });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());

    const officialSfId = standaloneFlightRecordId("proxy-official-1");
    const externalSfId = standaloneFlightRecordId("proxy-external-1");
    for (const [id, threadId, harnessId, isOfficial] of [
      [officialSfId, "proxy-official-1", "codex", true],
      [externalSfId, "proxy-external-1", "pi", false],
    ] as const) {
      writeFileSync(
        path.join(journalDir, `${id}.json`),
        JSON.stringify({
          formatVersion: 1,
          owner: { pid: 999_999_993, boot: 1 },
          record: {
            id,
            kind: "standalone-flight",
            threadId,
            harnessId,
            isOfficial,
            cwd: "/synthetic",
            turnId: `turn-${threadId}`,
            startedAtMs: Date.now() - 2_000,
            resumeAttemptCount: 0,
          },
        }),
      );
    }

    const owner = new SharedThreadOwner();
    cleanups.push(() => owner.close());
    const bridge = new SharedThreadBridge({
      connect: async () => owner.connect(),
      delegateCreates: true,
      diagnose: () => undefined,
    });
    const officialRequests: string[] = [];
    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      sharedThreads: bridge,
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_103,
        boot,
      }),
      createOfficialConnection: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const closed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        let buffer = "";
        stdin.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buffer.slice(0, nl)) as JsonObject;
            buffer = buffer.slice(nl + 1);
            if (typeof msg.method === "string" && "id" in msg) {
              officialRequests.push(msg.method);
              stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
            }
          }
        });
        const finish = () => {
          stdin.end();
          stdout.end();
          closed.resolve({ code: 0, signal: null });
        };
        return {
          stdin,
          stdout,
          stderr,
          closed: closed.promise,
          close: finish,
          stopProcess: async () => finish(),
        };
      },
    });
    cleanups.push(() => stopFixture(fixture));
    await fixture.ready;
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Neither record was adopted (still owned by dead pid 999_999_993) and no turn/start was issued.
    expect(officialRequests.includes("turn/start")).toBe(false);
    const persistedOfficial = JSON.parse(
      readFileSync(path.join(journalDir, `${officialSfId}.json`), "utf8"),
    );
    expect(persistedOfficial.owner.pid).toBe(999_999_993);
    expect(persistedOfficial.record.threadId).toBe("proxy-official-1");
    const persistedExternal = JSON.parse(
      readFileSync(path.join(journalDir, `${externalSfId}.json`), "utf8"),
    );
    expect(persistedExternal.owner.pid).toBe(999_999_993);
    expect(persistedExternal.record.threadId).toBe("proxy-external-1");
  });

  it("persists standalone-flight immediately on client-channel official turn/start and resumes on restart", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());
    const officialThreadId = "official-client-thread-1";
    const sfId = standaloneFlightRecordId(officialThreadId);

    const createScope = (onTurnStart?: (params: JsonObject) => void) => {
      const requests: Array<{ method: string; params: JsonObject }> = [];
      const scope = new OfficialRuntimeScope({
        permanentHome: path.join(dataDir, ".codex"),
        diagnosticOutput: new PassThrough(),
        createBackend: () => {
          const stdin = new PassThrough();
          const stdout = new PassThrough();
          const stderr = new PassThrough();
          const connClosed = Promise.withResolvers<{
            code: number | null;
            signal: NodeJS.Signals | null;
          }>();
          const backendClosed = Promise.withResolvers<{
            code: number | null;
            signal: NodeJS.Signals | null;
          }>();
          let buffer = "";
          stdin.on("data", (chunk: Buffer) => {
            buffer += chunk.toString("utf8");
            let nl: number;
            while ((nl = buffer.indexOf("\n")) >= 0) {
              const msg = JSON.parse(buffer.slice(0, nl)) as JsonObject;
              buffer = buffer.slice(nl + 1);
              if (typeof msg.method === "string" && "id" in msg) {
                const params = (msg.params ?? {}) as JsonObject;
                requests.push({ method: msg.method, params });
                if (msg.method === "thread/read") {
                  stdout.write(
                    `${JSON.stringify({
                      id: msg.id,
                      result: {
                        thread: {
                          id: officialThreadId,
                          cwd: "/synthetic",
                          status: { type: "idle" },
                          turns: [{ id: "client-turn-1", status: "interrupted", items: [] }],
                        },
                      },
                    })}\n`,
                  );
                } else if (msg.method === "thread/resume") {
                  stdout.write(
                    `${JSON.stringify({
                      id: msg.id,
                      result: {
                        thread: {
                          id: officialThreadId,
                          cwd: "/synthetic",
                          status: { type: "idle" },
                        },
                      },
                    })}\n`,
                  );
                } else if (msg.method === "turn/start") {
                  onTurnStart?.(params);
                  stdout.write(
                    `${JSON.stringify({
                      id: msg.id,
                      result: { turn: { id: "client-turn-1", status: "inProgress" } },
                    })}\n`,
                  );
                } else {
                  stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
                }
              }
            }
          });
          const finish = () => {
            stdin.end();
            stdout.end();
            connClosed.resolve({ code: 0, signal: null });
            backendClosed.resolve({ code: 0, signal: null });
          };
          return {
            closed: backendClosed.promise,
            start: async () => undefined,
            connect: async () => ({
              stdin,
              stdout,
              stderr,
              closed: connClosed.promise,
              close: finish,
            }),
            stop: async () => finish(),
          };
        },
      });
      return { scope, requests };
    };

    const firstScope = createScope();
    const firstStore = new MappingStore({ directory: dataDir });
    await firstStore.initialize();
    const first = createFixture({
      externalOnly: true,
      officialRuntimeScope: firstScope.scope,
      mappingStore: firstStore,
      mappingStoreDirectory: dataDir,
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_111,
        boot,
      }),
    });
    cleanups.push(async () => {
      await stopFixture(first);
      await firstScope.scope.close();
    });
    await first.ready;

    // Submit turn/start over the client channel (without emitting turn/started notification).
    const reply = await first.host.handleClientRequest("turn/start", {
      threadId: officialThreadId,
      input: [{ type: "text", text: "run via web client" }],
    });
    expect(reply).not.toHaveProperty("error");

    await waitUntil(() => existsSync(path.join(journalDir, `${sfId}.json`)));
    const persisted = JSON.parse(readFileSync(path.join(journalDir, `${sfId}.json`), "utf8"));
    expect(persisted.record).toMatchObject({
      kind: "standalone-flight",
      threadId: officialThreadId,
      harnessId: "codex",
      isOfficial: true,
      cwd: "/synthetic",
      turnId: "client-turn-1",
    });

    // Simulate Host restart while the turn is still in flight.
    first.host.close();
    await first.running;
    await firstScope.scope.close();

    const resumedTurnStarts: JsonObject[] = [];
    const secondScope = createScope((params) => resumedTurnStarts.push(params));
    const secondStore = new MappingStore({ directory: dataDir });
    await secondStore.initialize();
    const second = createFixture({
      externalOnly: true,
      officialRuntimeScope: secondScope.scope,
      mappingStore: secondStore,
      mappingStoreDirectory: dataDir,
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_112,
        boot,
      }),
    });
    cleanups.push(async () => {
      await closeFixture(second);
      await secondScope.scope.close();
    });

    await waitUntil(() => resumedTurnStarts.length === 1);
    expect(resumedTurnStarts[0]).toMatchObject({
      threadId: officialThreadId,
      input: [{ type: "text", text: RESTART_CONTINUATION_PROMPT }],
    });
  });

  it("clears waitingForInteraction on official Codex flights across Desktop reply and externalOnly serverRequest/resolved", async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), "codexhost-restart-journal-"));
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());

    // Part A: Desktop reply clears waitingForInteraction even if thread was not in #officialThreadCwds.
    const officialThreadId = "official-legacy-thread";
    const sfPath = path.join(journalDir, `${standaloneFlightRecordId(officialThreadId)}.json`);
    let officialStdout1: PassThrough | undefined;
    const fixture1 = createFixture({
      mappingStoreDirectory: dataDir,
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_041,
        boot,
      }),
      createOfficialConnection: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        officialStdout1 = stdout;
        const stderr = new PassThrough();
        const closed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        let buffer = "";
        stdin.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buffer.slice(0, nl)) as JsonObject;
            buffer = buffer.slice(nl + 1);
            if (typeof msg.method === "string" && "id" in msg) {
              if (msg.method === "turn/start") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: { turn: { id: "official-turn-a", status: "inProgress" } },
                  })}\n`,
                );
              } else {
                stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
              }
            }
          }
        });
        const finish = () => {
          stdin.end();
          stdout.end();
          closed.resolve({ code: 0, signal: null });
        };
        return {
          stdin,
          stdout,
          stderr,
          closed: closed.promise,
          close: finish,
          stopProcess: async () => finish(),
        };
      },
    });
    cleanups.push(() => stopFixture(fixture1));
    await fixture1.ready;

    writeRequest(fixture1.desktopInput, {
      id: 201,
      method: "turn/start",
      params: { threadId: officialThreadId, input: [{ type: "text", text: "go" }] },
    });
    await fixture1.collector.waitFor((m) => requestId(m, 201));
    await waitUntil(() => existsSync(sfPath));

    officialStdout1!.write(
      `${JSON.stringify({
        id: 501,
        method: "item/commandExecution/requestApproval",
        params: { threadId: officialThreadId, turnId: "official-turn-a", itemId: "item-1" },
      })}\n`,
    );
    const forwardedApproval = await fixture1.collector.waitFor(
      (m) => m.method === "item/commandExecution/requestApproval",
    );
    await waitUntil(() => {
      const parsed = JSON.parse(readFileSync(sfPath, "utf8"));
      return parsed.record.waitingForInteraction === true;
    });

    // Reply from Desktop -> must clear waitingForInteraction back to false!
    writeRequest(fixture1.desktopInput, {
      id: forwardedApproval.id!,
      result: { decision: "accept" },
    });
    await waitUntil(() => {
      const parsed = JSON.parse(readFileSync(sfPath, "utf8"));
      return parsed.record.waitingForInteraction !== true;
    });

    fixture1.host.close();
    await fixture1.running;

    // Restart -> must auto-resume officialThreadId because waitingForInteraction was cleared.
    const resumedRequests: string[] = [];
    const fixture2 = createFixture({
      mappingStoreDirectory: dataDir,
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_042,
        boot,
      }),
      createOfficialConnection: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const closed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        let buffer = "";
        stdin.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buffer.slice(0, nl)) as JsonObject;
            buffer = buffer.slice(nl + 1);
            if (typeof msg.method === "string" && "id" in msg) {
              resumedRequests.push(msg.method);
              if (msg.method === "thread/read") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: {
                      thread: {
                        id: officialThreadId,
                        cwd: "/synthetic",
                        status: { type: "idle" },
                        turns: [{ id: "official-turn-a", status: "interrupted", items: [] }],
                      },
                    },
                  })}\n`,
                );
              } else if (msg.method === "thread/resume") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: {
                      thread: { id: officialThreadId, cwd: "/synthetic", status: { type: "idle" } },
                    },
                  })}\n`,
                );
              } else if (msg.method === "turn/start") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: { turn: { id: "official-turn-b", status: "inProgress" } },
                  })}\n`,
                );
                setTimeout(() => {
                  stdout.write(
                    `${JSON.stringify({
                      method: "turn/completed",
                      params: {
                        threadId: officialThreadId,
                        turn: { id: "official-turn-b", status: "completed", items: [] },
                      },
                    })}\n`,
                  );
                }, 15);
              } else {
                stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
              }
            }
          }
        });
        const finish = () => {
          stdin.end();
          stdout.end();
          closed.resolve({ code: 0, signal: null });
        };
        return {
          stdin,
          stdout,
          stderr,
          closed: closed.promise,
          close: finish,
          stopProcess: async () => finish(),
        };
      },
    });
    cleanups.push(() => stopFixture(fixture2));
    await waitUntil(() => resumedRequests.includes("turn/start"));
    await waitUntil(() => !existsSync(sfPath));

    // Part B: externalOnly mode serverRequest/resolved (without threadId) clears waitingForInteraction on group-flight.
    const dataDirB = mkdtempSync(path.join(tmpdir(), "codexhost-restart-journal-b-"));
    const journalDirB = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDirB });
    let extOfficialStdout: PassThrough | undefined;
    const extScope = new OfficialRuntimeScope({
      permanentHome: path.join(dataDirB, ".codex"),
      diagnosticOutput: new PassThrough(),
      createBackend: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        extOfficialStdout = stdout;
        const stderr = new PassThrough();
        const connClosed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        const backendClosed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        let buffer = "";
        stdin.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buffer.slice(0, nl)) as JsonObject;
            buffer = buffer.slice(nl + 1);
            if (typeof msg.method === "string" && "id" in msg) {
              if (msg.method === "thread/start") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: { thread: { id: "codex-group-thread", cwd: "/synthetic" } },
                  })}\n`,
                );
              } else if (msg.method === "thread/resume") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: {
                      thread: {
                        id: "codex-group-thread",
                        cwd: "/synthetic",
                        status: { type: "idle" },
                      },
                    },
                  })}\n`,
                );
              } else if (msg.method === "turn/start") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: { turn: { id: "codex-group-turn-1", status: "inProgress" } },
                  })}\n`,
                );
              } else {
                stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
              }
            }
          }
        });
        const finish = () => {
          stdin.end();
          stdout.end();
          connClosed.resolve({ code: 0, signal: null });
          backendClosed.resolve({ code: 0, signal: null });
        };
        return {
          closed: backendClosed.promise,
          start: async () => undefined,
          connect: async () => ({
            stdin,
            stdout,
            stderr,
            closed: connClosed.promise,
            close: finish,
          }),
          stop: async () => finish(),
        };
      },
    });
    await extScope.start();

    const extMappingStore = new MappingStore({ directory: dataDirB });
    await extMappingStore.initialize();
    const extFixture = createFixture({
      externalOnly: true,
      officialRuntimeScope: extScope,
      mappingStore: extMappingStore,
      mappingStoreDirectory: dataDirB,
      restartTaskStore: new FileRestartTaskJournalStore(journalDirB, undefined, {
        pid: 999_043,
        boot,
      }),
    });
    cleanups.push(async () => {
      await stopFixture(extFixture);
      await extScope.close();
    });
    await extFixture.ready;

    const createGroupReply = await extFixture.host.handleClientRequest(GROUPS_CREATE_METHOD, {
      defaultCwd: "/synthetic",
      members: [{ kind: "harness", harnessId: "codex", handle: "codexer", displayName: "Codexer" }],
    });
    expect(createGroupReply).not.toHaveProperty("error");
    const extRoom = groupsCreateResultSchema.parse(
      (createGroupReply as { result: JsonObject }).result,
    ).room;
    const extMemberId = extRoom.members[0]!.memberId;
    const extMemberThreadId = extRoom.members[0]!.threadId;
    const gfPath = path.join(
      journalDirB,
      `${groupFlightRecordId(extRoom.roomId, extMemberId)}.json`,
    );

    await extFixture.host.handleClientRequest(GROUPS_POST_MESSAGE_METHOD, {
      roomId: extRoom.roomId,
      content: `${formatGroupMemberMentionLink("codexer", extMemberId)} inspect`,
    });
    await waitUntil(() => existsSync(gfPath));

    extOfficialStdout!.write(
      `${JSON.stringify({
        id: 808,
        method: "item/commandExecution/requestApproval",
        params: { threadId: extMemberThreadId, turnId: "codex-group-turn-1", itemId: "cmd-1" },
      })}\n`,
    );
    await waitUntil(() => {
      const parsed = JSON.parse(readFileSync(gfPath, "utf8"));
      return parsed.record.waitingForInteraction === true;
    });

    // serverRequest/resolved carries only requestId (no threadId) -> must still clear waitingForInteraction!
    extOfficialStdout!.write(
      `${JSON.stringify({
        method: "serverRequest/resolved",
        params: { requestId: 808 },
      })}\n`,
    );
    await waitUntil(() => {
      const parsed = JSON.parse(readFileSync(gfPath, "utf8"));
      return parsed.record.waitingForInteraction !== true;
    });
  });
});

describe("DelegationWatchService integration with RestartTaskJournal", () => {
  it("suppresses false crossedRestart interrupted notices while RestartTaskJournal resumes the child Thread and delivers completed once finished", async () => {
    vi.useFakeTimers();
    const watchStore = memoryWatchStore();
    const threads: Record<
      string,
      { status: "running" | "completed" | "interrupted"; turnId?: string }
    > = {
      child: { status: "running", turnId: "turn-1" },
      parent: { status: "completed" },
    };
    const sent: ThreadSendInput[] = [];
    const read = vi.fn(async ({ threadId }: { threadId: string }) => {
      const t = threads[threadId];
      if (!t) throw new DelegationControlError("THREAD_NOT_FOUND", "not found");
      return {
        threadId,
        harnessId: "pi",
        status: t.status,
        turn: { turnId: t.turnId ?? "turn-1", status: t.status },
        progress: [],
        result: { availability: t.status === "completed" ? "available" : "pending" },
      } as DelegationThreadSnapshot;
    });
    const send = vi.fn(async (input: ThreadSendInput) => {
      sent.push(input);
      return {
        threadId: input.threadId,
        turnId: "notify-1",
        harnessId: "codex" as const,
        status: "running" as const,
        next: { read: "read", wait: "wait" },
      };
    });

    // Before restart: watch child.
    const beforeWatch = new DelegationWatchService(
      { read, send },
      { store: watchStore, pollIntervalMs: 500, restoreGraceMs: 60_000 },
    );
    await beforeWatch.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
    beforeWatch.close();
    read.mockClear();
    send.mockClear();

    // After restart: child initially reads as interrupted before recovery starts the new Turn.
    threads.child = { status: "interrupted", turnId: "turn-1" };
    let resuming = true;
    const registry = new DelegationControlRegistry({
      watchStore,
      watchOptions: { pollIntervalMs: 500 },
    });
    cleanups.push(() => registry.close());

    const resumedListeners = new Set<(threadId: string) => void>();
    registry.register({
      listHarnesses: async () => ({ harnesses: ["pi"] }),
      inspect: async () => {
        throw new Error("unused");
      },
      start: async () => {
        throw new Error("unused");
      },
      send,
      cancel: async () => {
        throw new Error("unused");
      },
      read,
      wait: async () => {
        throw new Error("unused");
      },
      answer: async () => {
        throw new Error("unused");
      },
      list: async () => ({ threads: [], nextCursor: null }),
      canHandleStart: () => false,
      ownsThread: (id) => id === "child" || id === "parent",
      isRestartResuming: (id) => id === "child" && resuming,
      onRestartResumed: (listener) => {
        resumedListeners.add(listener);
        return () => resumedListeners.delete(listener);
      },
    });

    // Advance timers while recovery is still starting -> must NOT report interrupted!
    await vi.advanceTimersByTimeAsync(1_500);
    expect(sent).toEqual([]);

    // Recovery starts the new Turn and notifies listeners.
    threads.child = { status: "completed", turnId: "turn-2" };
    resuming = false;
    for (const listener of resumedListeners) listener("child");

    await vi.advanceTimersByTimeAsync(500);
    expect(sent).toHaveLength(1);
    expect(parseThreadWatchNotice(sent[0]!.message)).toEqual([
      { threadId: "child", label: "child", outcome: "completed" },
    ]);
  });

  it("waits for whenRestartAdoptionSettled before observing local watches", async () => {
    vi.useFakeTimers();
    const watchStore = memoryWatchStore();
    let status: "running" | "completed" = "running";
    const read = vi.fn(async () => ({
      threadId: "child",
      harnessId: "pi" as const,
      status,
      turn: { turnId: "turn-1", status },
      progress: [],
      result: { availability: "available" as const },
    }));
    const send = vi.fn(async (input: ThreadSendInput) => ({
      threadId: input.threadId,
      turnId: "notify-1",
      harnessId: "codex" as const,
      status: "running" as const,
      next: { read: "read", wait: "wait" },
    }));

    const beforeWatch = new DelegationWatchService(
      { read, send },
      { store: watchStore, pollIntervalMs: 500, restoreGraceMs: 60_000 },
    );
    const registered = await beforeWatch.watch({
      threadId: "child",
      notifyThreadId: "parent",
      timeoutMs: 60_000,
    });
    expect(registered.state).toBe("watching");
    expect(watchStore.records.size).toBe(1);
    beforeWatch.close();
    read.mockClear();
    send.mockClear();

    const adoptionSettled = Promise.withResolvers<void>();
    let resuming = false;
    const registry = new DelegationControlRegistry({
      watchStore,
      watchOptions: { pollIntervalMs: 500 },
    });
    cleanups.push(() => registry.close());
    registry.register({
      listHarnesses: async () => ({ harnesses: ["pi"] }),
      inspect: async () => {
        throw new Error("unused");
      },
      start: async () => {
        throw new Error("unused");
      },
      send,
      cancel: async () => {
        throw new Error("unused");
      },
      read,
      wait: async () => {
        throw new Error("unused");
      },
      answer: async () => {
        throw new Error("unused");
      },
      list: async () => ({ threads: [], nextCursor: null }),
      canHandleStart: () => false,
      ownsThread: (id) => id === "child" || id === "parent",
      isRestartResuming: (id) => id === "child" && resuming,
      whenRestartAdoptionSettled: () => adoptionSettled.promise,
    });

    await vi.advanceTimersByTimeAsync(1_500);
    expect(read).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    resuming = true;
    adoptionSettled.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();

    status = "completed";
    resuming = false;
    await vi.advanceTimersByTimeAsync(500);
    expect(read).toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe("CodeRabbit PR #1840 regression coverage", () => {
  it("keeps live owner records across wall-clock shifts, deduplicates formal+claim, and restores claims on save failure", async () => {
    const dataDir = tempDirectory();
    const dir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const store = new FileRestartTaskJournalStore(dir);

    // 1. Live owner with a skewed wall-clock `boot` value (>5s difference) must NOT be adopted.
    const skewedId = standaloneFlightRecordId("skewed-live");
    await store.save({
      id: skewedId,
      kind: "standalone-flight",
      threadId: "skewed-live",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/work",
      turnId: "turn-live",
      startedAtMs: 1_000,
      resumeAttemptCount: 0,
    });
    const skewedRaw = JSON.parse(readFileSync(path.join(dir, `${skewedId}.json`), "utf8"));
    skewedRaw.owner.boot = skewedRaw.owner.boot - 3_600;
    writeFileSync(path.join(dir, `${skewedId}.json`), JSON.stringify(skewedRaw));
    expect(await store.adopt()).toEqual([]);

    // 2. Formal file + dead leftover claim for the same task ID: adopt once and keep newer formal state.
    const dupId = standaloneFlightRecordId("dup-task");
    writeFileSync(
      path.join(dir, `${dupId}.json`),
      JSON.stringify({
        formatVersion: 1,
        owner: { pid: 999_999_999, boot: 1 },
        record: {
          id: dupId,
          kind: "standalone-flight",
          threadId: "dup-task",
          harnessId: "pi",
          isOfficial: false,
          cwd: "/work",
          turnId: "turn-newer",
          startedAtMs: 5_000,
          resumeAttemptCount: 0,
        },
      }),
    );
    writeFileSync(
      path.join(dir, `${dupId}.json.claim-999999998.abcd`),
      JSON.stringify({
        formatVersion: 1,
        owner: { pid: 999_999_998, boot: 1 },
        record: {
          id: dupId,
          kind: "standalone-flight",
          threadId: "dup-task",
          harnessId: "pi",
          isOfficial: false,
          cwd: "/work",
          turnId: "turn-stale",
          startedAtMs: 1_000,
          resumeAttemptCount: 0,
        },
      }),
    );
    const adoptedDup = await store.adopt();
    expect(adoptedDup).toHaveLength(1);
    expect((adoptedDup[0] as StandaloneFlightRecord).turnId).toBe("turn-newer");
    expect(readdirSync(dir).some((name) => name.startsWith(`${dupId}.json.claim-`))).toBe(false);

    // 3. save() failure during adopt() restores the original file so the same store can retry later.
    const retryId = standaloneFlightRecordId("retry-save");
    writeFileSync(
      path.join(dir, `${retryId}.json`),
      JSON.stringify({
        formatVersion: 1,
        owner: { pid: 999_999_997, boot: 1 },
        record: {
          id: retryId,
          kind: "standalone-flight",
          threadId: "retry-save",
          harnessId: "pi",
          isOfficial: false,
          cwd: "/work",
          turnId: "turn-retry",
          startedAtMs: 6_000,
          resumeAttemptCount: 0,
        },
      }),
    );
    const flakyStore = new FileRestartTaskJournalStore(dir);
    let failNextSave = true;
    const origSave = flakyStore.save.bind(flakyStore);
    flakyStore.save = async (record) => {
      if (failNextSave) {
        failNextSave = false;
        throw new Error("ENOSPC");
      }
      return origSave(record);
    };
    const firstTry = await flakyStore.adopt();
    expect(firstTry).toEqual([]);
    expect(existsSync(path.join(dir, `${retryId}.json`))).toBe(true);
    const secondTry = await flakyStore.adopt();
    expect(secondTry.map((r) => r.id)).toEqual([retryId]);
  });

  it("handles group stop mid-inspection, commentaryFallback recovery, missing triggerSeq, coalesced resume flags, and failed #complete", async () => {
    const nowIso = new Date().toISOString();
    const mkRoom = (roomId: string, lastSeq = 0): GroupRoom => ({
      roomId,
      title: roomId,
      createdAt: nowIso,
      updatedAt: nowIso,
      lastSeq,
      humanEpoch: 1,
      rosterVersion: 1,
      memoryVersion: 0,
      allowAgentMentions: true,
      relayPaused: false,
      members: [
        {
          memberId: "m1",
          handle: "alice",
          displayName: "Alice",
          threadId: "t-alice",
          harnessId: "codex",
          status: "active",
          joinedAt: nowIso,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
        {
          memberId: "m2",
          handle: "bob",
          displayName: "Bob",
          threadId: "t-bob",
          harnessId: "codex",
          status: "active",
          joinedAt: nowIso,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
        {
          memberId: "m3",
          handle: "carol",
          displayName: "Carol",
          threadId: "t-carol",
          harnessId: "codex",
          status: "active",
          joinedAt: nowIso,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
      ],
    });

    const rooms = new Map<string, GroupRoom>([
      ["room-stop", mkRoom("room-stop", 1)],
      ["room-commentary", mkRoom("room-commentary", 1)],
      ["room-relay", mkRoom("room-relay", 1)],
      ["room-rebind", mkRoom("room-rebind", 2)],
    ]);
    const messagesByRoom = new Map<string, GroupMessage[]>([
      [
        "room-rebind",
        [
          {
            roomId: "room-rebind",
            seq: 1,
            messageId: "m-1",
            senderType: "user",
            content: "msg 1",
            mentionedMemberIds: ["m1"],
            hopCount: 0,
            createdAt: nowIso,
          },
          {
            roomId: "room-rebind",
            seq: 2,
            messageId: "m-2",
            senderType: "user",
            content: "msg 2",
            mentionedMemberIds: ["m1"],
            hopCount: 0,
            createdAt: nowIso,
          },
        ],
      ],
    ]);
    let failNextAppend = false;
    const store: GroupRoomStore = {
      listGroupRooms: async () => [...rooms.values()].map((r) => structuredClone(r)),
      getGroupRoom: async (roomId) => {
        const room = rooms.get(roomId);
        return room ? structuredClone(room) : null;
      },
      saveGroupRoom: async (room) => {
        const clone = structuredClone(room);
        rooms.set(room.roomId, clone);
        return structuredClone(clone);
      },
      deleteGroupRoom: async (roomId) => {
        rooms.delete(roomId);
      },
      appendGroupMessage: async (msg) => {
        if (failNextAppend) {
          failNextAppend = false;
          throw new Error("disk error on append");
        }
        const list = messagesByRoom.get(msg.roomId) ?? [];
        list.push(structuredClone(msg));
        messagesByRoom.set(msg.roomId, list);
        return structuredClone(msg);
      },
      readGroupMessages: async (roomId, options) => {
        const list = messagesByRoom.get(roomId) ?? [];
        const fromSeq = options?.fromSeq ?? 1;
        const toSeq = options?.toSeq;
        return {
          messages: list
            .filter((m) => m.seq >= fromSeq && (toSeq === undefined || m.seq <= toSeq))
            .map((m) => structuredClone(m)),
          hasMore: false,
        };
      },
      readGroupMemory: async () => "",
      writeGroupMemory: async () => undefined,
    };

    const memStore = memoryJournalStore();
    const journal = new RestartTaskJournal({ store: memStore });
    const inspectGate = Promise.withResolvers<void>();
    const inspectStarted = Promise.withResolvers<void>();
    const startGate = Promise.withResolvers<void>();
    const startEntered = Promise.withResolvers<void>();
    let turnCounter = 0;

    const host = new GroupRoomHost({
      store,
      restartJournal: journal,
      getThread: async (threadId) => ({ threadId, harnessId: "codex", cwd: "/synthetic" }),
      createThread: async () => ({ threadId: "t-rebind-1", harnessId: "codex", cwd: "/synthetic" }),
      activeTurn: () => null,
      changed: () => undefined,
      diagnose: () => undefined,
      inspectTurnOutcome: async (_threadId, _harnessId, turnId) => {
        if (turnId === "turn-stop") {
          inspectStarted.resolve();
          await inspectGate.promise;
          return { status: "interrupted" };
        }
        if (turnId === "turn-commentary") {
          return { status: "completed", commentaryFallback: "Handing off to @bob" };
        }
        return { status: "interrupted" };
      },
      startTurn: async (threadId, _context, claimWake) => {
        if (threadId === "t-carol") {
          startEntered.resolve();
          await startGate.promise;
        }
        if (!claimWake()) return null;
        return `new-turn-${++turnCounter}`;
      },
    });
    cleanups.push(() => host.close());

    memStore.records.set(groupFlightRecordId("room-stop", "m1"), {
      id: groupFlightRecordId("room-stop", "m1"),
      kind: "group-flight",
      roomId: "room-stop",
      memberId: "m1",
      threadId: "t-alice",
      harnessId: "codex",
      turnId: "turn-stop",
      previousDeliveredSeq: 0,
      wake: { roomId: "room-stop", memberId: "m1", epoch: 1, hop: 0, relayGeneration: 0 },
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 0,
    });
    memStore.records.set(groupFlightRecordId("room-commentary", "m1"), {
      id: groupFlightRecordId("room-commentary", "m1"),
      kind: "group-flight",
      roomId: "room-commentary",
      memberId: "m1",
      threadId: "t-alice",
      harnessId: "codex",
      turnId: "turn-commentary",
      previousDeliveredSeq: 0,
      wake: { roomId: "room-commentary", memberId: "m1", epoch: 1, hop: 0, relayGeneration: 0 },
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 0,
    });
    memStore.records.set(groupFlightRecordId("room-relay", "m3"), {
      id: groupFlightRecordId("room-relay", "m3"),
      kind: "group-flight",
      roomId: "room-relay",
      memberId: "m3",
      threadId: "t-carol",
      harnessId: "codex",
      turnId: "turn-relay",
      previousDeliveredSeq: 0,
      wake: { roomId: "room-relay", memberId: "m3", epoch: 1, hop: 1, relayGeneration: 0 },
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 0,
    });

    const adopted = await journal.adopt();
    const recovering = host.recoverRestartedTasks({
      groupFlights: adopted.groupFlights,
      groupPending: adopted.groupPending,
    });

    await inspectStarted.promise;
    await host.stop({ roomId: "room-stop" });
    inspectGate.resolve();

    // Coalesce a new wake on t-carol while startTurn is waiting to claim; resuming flag stays true until replacement finishes.
    await startEntered.promise;
    await host.post({ roomId: "room-relay", content: "@carol extra follow-up" });
    expect(journal.isResuming("t-carol")).toBe(true);
    startGate.resolve();
    await recovering;
    await journal.flush();

    expect(memStore.records.has(groupFlightRecordId("room-stop", "m1"))).toBe(false);
    expect(
      messagesByRoom
        .get("room-commentary")
        ?.some((m) => m.content.includes("Handing off to") && m.mentionedMemberIds.includes("m2")),
    ).toBe(true);
    await waitUntil(() => !journal.isResuming("t-carol"));

    // Rebind without triggerSeq saves deliveredSeq as triggerSeq on group-flight,
    // and failed #complete retains group-flight in journal.
    const createdRebind = await host.create({
      title: "rebind",
      members: [
        {
          handle: "alice",
          displayName: "Alice",
          harnessId: "codex",
          cwd: "/synthetic",
        },
      ],
    });
    const rebindRoomId = createdRebind.room.roomId;
    const rebindMemberId = createdRebind.room.members[0]!.memberId;
    await host.post({ roomId: rebindRoomId, content: "msg 1" });
    await host.post({ roomId: rebindRoomId, content: "msg 2" });
    await host.rebindMember({
      roomId: rebindRoomId,
      memberId: rebindMemberId,
      threadId: "t-rebind-2",
      redeliverFrom: 1,
    });
    await waitUntil(() => {
      const rec = memStore.records.get(groupFlightRecordId(rebindRoomId, rebindMemberId)) as
        GroupFlightRecord | undefined;
      return Boolean(rec?.turnId);
    });
    const rebindFlight = memStore.records.get(
      groupFlightRecordId(rebindRoomId, rebindMemberId),
    ) as GroupFlightRecord;
    expect(rebindFlight.wake.triggerSeq).toBe(2);

    failNextAppend = true;
    host.turnCompleted("t-rebind-2", rebindFlight.turnId!, () => "reply that failed to persist");
    await new Promise((r) => setTimeout(r, 30));
    await journal.flush();
    expect(memStore.records.has(groupFlightRecordId(rebindRoomId, rebindMemberId))).toBe(true);
  });

  it("does not block Host startup when inflight-tasks is a regular file (ENOTDIR)", async () => {
    const dataDir = tempDirectory();
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(path.join(dataDir, "inflight-tasks"), "not a directory");
    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", createRestartablePiAdapter().adapter]]),
    });
    cleanups.push(() => stopFixture(fixture));
    const threadId = await startPiThread(fixture);
    expect(typeof threadId).toBe("string");
  });

  it("keeps active official standalone-flight when turn/interrupt targets a stale turnId or is rejected", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const officialThreadId = "official-interrupt-guard";
    const sfId = standaloneFlightRecordId(officialThreadId);
    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      createOfficialConnection: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        const closed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        let buf = "";
        stdin.on("data", (chunk: Buffer) => {
          buf += chunk.toString("utf8");
          let nl: number;
          while ((nl = buf.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buf.slice(0, nl)) as JsonObject;
            buf = buf.slice(nl + 1);
            if (msg.method === "initialize") {
              stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
            } else if (msg.method === "turn/start") {
              stdout.write(
                `${JSON.stringify({ id: msg.id, result: { turn: { id: "turn-B", status: "inProgress" } } })}\n`,
              );
            } else if (msg.method === "turn/interrupt") {
              stdout.write(
                `${JSON.stringify({ id: msg.id, error: { code: -32000, message: "already finished" } })}\n`,
              );
            }
          }
        });
        const finish = () => {
          stdin.end();
          stdout.end();
          closed.resolve({ code: 0, signal: null });
        };
        return {
          stdin,
          stdout,
          stderr,
          closed: closed.promise,
          close: finish,
          stopProcess: async () => finish(),
        };
      },
    });
    cleanups.push(() => stopFixture(fixture));
    await fixture.ready;

    writeRequest(fixture.desktopInput, {
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "test", version: "1.0" }, capabilities: {} },
    });
    await fixture.collector.waitFor((m) => m.id === 1);

    writeRequest(fixture.desktopInput, {
      id: 2,
      method: "turn/start",
      params: { threadId: officialThreadId, cwd: "/work", input: [{ type: "text", text: "go" }] },
    });
    await fixture.collector.waitFor((m) => m.id === 2);
    await waitUntil(() => {
      try {
        const parsed = JSON.parse(readFileSync(path.join(journalDir, `${sfId}.json`), "utf8"));
        return parsed.record.turnId === "turn-B";
      } catch {
        return false;
      }
    });

    writeRequest(fixture.desktopInput, {
      id: 3,
      method: "turn/interrupt",
      params: { threadId: officialThreadId, turnId: "turn-A" },
    });
    const interruptReply = await fixture.collector.waitFor((m) => m.id === 3);
    expect(interruptReply.id).toBe(3);
    await new Promise((r) => setTimeout(r, 40));
    expect(existsSync(path.join(journalDir, `${sfId}.json`))).toBe(true);
  });

  it("reconciles submitted external queue items on restart and pauses outcome-unknown entries without resending", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());
    const pi = createRestartablePiAdapter();
    const first = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", pi.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_201,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(first));

    const threadId = await startPiThread(first);
    const session1 = pi.adapter.sessions[0]!;
    await startPiTurn(first, threadId);

    writeRequest(first.desktopInput, {
      id: 50,
      method: "thread/queue/add",
      params: {
        threadId,
        clientUserMessageId: "c-q1",
        input: [{ type: "text", text: "Q1 already sent" }],
      },
    });
    const q1Reply = await first.collector.waitFor((m) => m.id === 50);
    const q1Id = ((q1Reply.result as JsonObject).queuedSubmission as JsonObject).id as string;
    writeRequest(first.desktopInput, {
      id: 51,
      method: "thread/queue/add",
      params: {
        threadId,
        clientUserMessageId: "c-q2",
        input: [{ type: "text", text: "Q2 still waiting" }],
      },
    });
    await first.collector.waitFor((m) => m.id === 51);

    first.host.close();
    await first.running;

    // Simulate Host crashed right after Q1 was submitted as turn-q1 and accepted by Harness,
    // before Q1 was deleted from standalone-queued.
    const q1File = path.join(journalDir, `${standaloneQueuedRecordId(threadId, q1Id)}.json`);
    const q1Json = JSON.parse(readFileSync(q1File, "utf8"));
    const acceptedQ1TurnId = hostTurnIdSchema.parse("turn-q1-accepted");
    q1Json.record.submittedTurnId = acceptedQ1TurnId;
    writeFileSync(q1File, JSON.stringify(q1Json));
    rmSync(path.join(journalDir, `${standaloneFlightRecordId(threadId)}.json`), { force: true });

    const mappingStore = new MappingStore({ directory: dataDir });
    await mappingStore.initialize();
    await mappingStore.upsertTurnMappings(hostThreadIdSchema.parse(threadId), [
      {
        hostTurnId: acceptedQ1TurnId,
        nativeTurnRef: {
          harnessId: harnessIdSchema.parse("pi"),
          nativeSessionId: session1.initialState.nativeRef.nativeSessionId,
          nativeTurnKey: "native-q1",
          formatVersion: 1,
        },
      },
    ]);
    await mappingStore.close();

    const pi2 = createRestartablePiAdapter();
    pi2.setSnapshot(session1.initialState.nativeRef.nativeSessionId, {
      turns: [
        {
          nativeTurnRef: {
            harnessId: "pi",
            nativeSessionId: session1.initialState.nativeRef.nativeSessionId,
            nativeTurnKey: "native-q1",
            formatVersion: 1,
          },
          input: [{ type: "text", text: "Q1 already sent" }],
          items: [],
          outcome: { status: "succeeded" },
        },
      ],
    });
    const second = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", pi2.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_202,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(second));

    await waitUntil(() => pi2.reopenedSessions.length >= 1);
    const reopened = pi2.reopenedSessions.at(-1)!;
    await waitUntil(() => reopened.startedTurns.length >= 1);
    expect(reopened.startedTurns).toHaveLength(1);
    expect(reopened.startedTurns[0]?.input).toEqual([{ type: "text", text: "Q2 still waiting" }]);

    // Also verify outcome-unknown submitted item pauses queue without auto-sending.
    const dataDir2 = tempDirectory();
    const journalDir2 = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir2 });
    const piUnknown1 = createRestartablePiAdapter();
    const unknownFirst = createFixture({
      mappingStoreDirectory: dataDir2,
      externalAdapters: new Map([["pi", piUnknown1.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir2, undefined, {
        pid: 999_203,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(unknownFirst));
    const unknownThreadId = await startPiThread(unknownFirst);
    const unknownSession = piUnknown1.adapter.sessions[0]!;
    await startPiTurn(unknownFirst, unknownThreadId);
    writeRequest(unknownFirst.desktopInput, {
      id: 60,
      method: "thread/queue/add",
      params: { threadId: unknownThreadId, input: [{ type: "text", text: "Q-unknown" }] },
    });
    const quReply = await unknownFirst.collector.waitFor((m) => m.id === 60);
    const quId = ((quReply.result as JsonObject).queuedSubmission as JsonObject).id as string;
    await closeFixture(unknownFirst);

    const quFile = path.join(
      journalDir2,
      `${standaloneQueuedRecordId(unknownThreadId, quId)}.json`,
    );
    const quJson = JSON.parse(readFileSync(quFile, "utf8"));
    quJson.record.submittedTurnId = "turn-never-confirmed";
    writeFileSync(quFile, JSON.stringify(quJson));
    rmSync(path.join(journalDir2, `${standaloneFlightRecordId(unknownThreadId)}.json`), {
      force: true,
    });

    const pi3 = createRestartablePiAdapter();
    pi3.setSnapshot(unknownSession.initialState.nativeRef.nativeSessionId, { turns: [] });
    const third = createFixture({
      mappingStoreDirectory: dataDir2,
      externalAdapters: new Map([["pi", pi3.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir2, undefined, {
        pid: 999_204,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(third));

    await waitUntil(() => pi3.reopenedSessions.length >= 1);
    await new Promise((r) => setTimeout(r, 80));
    expect(pi3.reopenedSessions.at(-1)!.startedTurns).toHaveLength(0);
    writeRequest(third.desktopInput, {
      id: 61,
      method: "thread/queue/list",
      params: { threadId: unknownThreadId },
    });
    const listReply = await third.collector.waitFor((m) => m.id === 61);
    expect(((listReply.result as JsonObject).data as JsonObject[]).length).toBe(1);
  });
});

describe("CodeRabbit PR #1840 round 2 regression coverage", () => {
  it("keeps waitingForInteraction when official requestUserInput reply send fails until serverRequest/resolved", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());
    const officialThreadId = "official-question-send-fail";
    const sfId = standaloneFlightRecordId(officialThreadId);
    const sfPath = path.join(journalDir, `${sfId}.json`);
    let officialStdout: PassThrough | null = null;
    let officialStdin: PassThrough | null = null;
    let closeOfficialOnReply = false;

    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_301,
        boot,
      }),
      createOfficialConnection: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        officialStdin = stdin;
        officialStdout = stdout;
        const closed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        let buffer = "";
        stdin.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buffer.slice(0, nl)) as JsonObject;
            buffer = buffer.slice(nl + 1);
            if (typeof msg.method === "string" && "id" in msg) {
              if (msg.method === "turn/start") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: { turn: { id: "turn-q-fail", status: "inProgress" } },
                  })}\n`,
                );
              } else {
                stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
              }
            }
          }
        });
        const finish = () => {
          stdin.end();
          stdout.end();
          closed.resolve({ code: 0, signal: null });
        };
        return {
          stdin,
          stdout,
          stderr,
          closed: closed.promise,
          close: finish,
          stopProcess: async () => finish(),
        };
      },
    });
    cleanups.push(() => stopFixture(fixture));
    await fixture.ready;

    writeRequest(fixture.desktopInput, {
      id: 301,
      method: "turn/start",
      params: { threadId: officialThreadId, input: [{ type: "text", text: "ask user" }] },
    });
    await fixture.collector.waitFor((m) => requestId(m, 301));
    await waitUntil(() => existsSync(sfPath));

    officialStdout!.write(
      `${JSON.stringify({
        id: 701,
        method: "item/tool/requestUserInput",
        params: {
          threadId: officialThreadId,
          turnId: "turn-q-fail",
          itemId: "item-q",
          questions: [],
        },
      })}\n`,
    );
    const forwardedQuestion = await fixture.collector.waitFor(
      (m) => m.method === "item/tool/requestUserInput",
    );
    await waitUntil(() => {
      const parsed = JSON.parse(readFileSync(sfPath, "utf8"));
      return parsed.record.waitingForInteraction === true;
    });

    // Make stdin.write fail synchronously when sending the response to the native runtime.
    closeOfficialOnReply = true;
    const origWrite = officialStdin!.write.bind(officialStdin);
    officialStdin!.write = ((...args: unknown[]) => {
      if (closeOfficialOnReply && String(args[0]).includes('"id":701')) {
        throw new Error("official stdin closed");
      }
      return (origWrite as (...a: unknown[]) => boolean)(...args);
    }) as typeof officialStdin.write;

    writeRequest(fixture.desktopInput, {
      id: forwardedQuestion.id!,
      result: { answers: { q1: { answers: ["yes"] } } },
    });
    // Wait long enough for QuestionInteractions.#send -> finally -> retire() to run.
    await new Promise((r) => setTimeout(r, 40));
    const afterFail = JSON.parse(readFileSync(sfPath, "utf8"));
    expect(afterFail.record.waitingForInteraction).toBe(true);

    // Duplicate reply must not be forwarded, and serverRequest/resolved must clear waitingForInteraction.
    closeOfficialOnReply = false;
    officialStdout!.write(
      `${JSON.stringify({
        method: "serverRequest/resolved",
        params: { requestId: 701, threadId: officialThreadId },
      })}\n`,
    );
    await waitUntil(() => {
      const parsed = JSON.parse(readFileSync(sfPath, "utf8"));
      return parsed.record.waitingForInteraction !== true;
    });
  });

  it("does not let pending local restart adoption block remote watches, settled hosts, or pending deliveries", async () => {
    vi.useFakeTimers();
    const watchStore = memoryWatchStore();
    const read = vi.fn(async (input: { threadId: string; hostId?: string }) => {
      if (input.hostId === "remote-peer:peer-b") {
        return {
          hostId: "remote-peer:peer-b",
          threadId: input.threadId,
          harnessId: "pi" as const,
          status: "completed" as const,
          turn: { turnId: "remote-turn-1", status: "completed" as const },
          progress: [],
          result: { availability: "available" as const },
        };
      }
      return {
        threadId: input.threadId,
        harnessId: "pi" as const,
        status: "completed" as const,
        turn: { turnId: "local-turn-1", status: "completed" as const },
        progress: [],
        result: { availability: "available" as const },
      };
    });
    const send = vi.fn(async (input: ThreadSendInput) => ({
      threadId: input.threadId,
      turnId: "notify-1",
      harnessId: "codex" as const,
      status: "running" as const,
      next: { read: "read", wait: "wait" },
    }));

    // Seed a restored local watch and a restored pendingDelivery mailbox message.
    await watchStore.save({
      id: "w-local-pending",
      threadId: "child-a",
      notifyThreadId: "parent",
      timeoutMs: 60_000,
      registeredAt: new Date(Date.now() - 1_000).toISOString(),
      deadline: Date.now() + 60_000,
      state: "watching",
    });
    await watchStore.save({
      id: "w-ready-mail",
      threadId: "sender-1",
      notifyThreadId: "parent",
      from: "sender-1",
      message: "ready delivery",
      timeoutMs: 60_000,
      registeredAt: new Date(Date.now() - 1_000).toISOString(),
      deadline: Date.now() + 60_000,
      deliveryDeadline: Date.now() + 60_000,
      state: "pendingDelivery",
      outcome: "completed",
    });

    const adoptionSettledA = Promise.withResolvers<void>();
    const registry = new DelegationControlRegistry({
      watchStore,
      watchOptions: { pollIntervalMs: 200, remotePollIntervalMs: 200 },
      remotePeer: {
        listHosts: async () => ({ hosts: [] }),
        call: async (request) =>
          read({
            hostId: "remote-peer:peer-b",
            threadId: String((request.input as JsonObject).threadId),
          }),
      },
    });
    cleanups.push(() => registry.close());

    const makeReg = (owns: (id: string) => boolean, whenAdoption?: () => Promise<void>) => ({
      listHarnesses: async () => ({ harnesses: ["pi" as const] }),
      inspect: async () => {
        throw new Error("unused");
      },
      start: async () => {
        throw new Error("unused");
      },
      send,
      cancel: async () => {
        throw new Error("unused");
      },
      read,
      wait: async () => {
        throw new Error("unused");
      },
      answer: async () => {
        throw new Error("unused");
      },
      list: async () => ({ threads: [], nextCursor: null }),
      canHandleStart: () => false,
      ownsThread: owns,
      ...(whenAdoption ? { whenRestartAdoptionSettled: whenAdoption } : {}),
    });

    // Host A is still adopting; Host B is already settled.
    registry.register(
      makeReg(
        (id) => id === "child-a",
        () => adoptionSettledA.promise,
      ),
    );
    registry.register(makeReg((id) => id === "child-b" || id === "parent"));

    await registry.watch({
      threadId: "child-b",
      notifyThreadId: "parent",
      timeoutMs: 60_000,
    });
    await registry.watch({
      hostId: "remote-peer:peer-b",
      threadId: "remote-child",
      notifyThreadId: "parent",
      timeoutMs: 60_000,
    });

    await vi.advanceTimersByTimeAsync(250);
    // While Host A is still adopting: child-a is NOT read, but child-b, remote-child, and pendingDelivery ARE handled!
    expect(read).not.toHaveBeenCalledWith(expect.objectContaining({ threadId: "child-a" }));
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ threadId: "child-b" }));
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ hostId: "remote-peer:peer-b", threadId: "remote-child" }),
    );
    expect(send).toHaveBeenCalled();

    // Settling Host A immediately triggers observation of child-a.
    adoptionSettledA.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ threadId: "child-a" }));
  });

  it("propagates markStandaloneQueuedSubmitted write failures and blocks auto-start of submitted adopted queue items before reconciliation", async () => {
    const store = memoryJournalStore();
    const originalSave = store.save.bind(store);
    let failSave = false;
    store.save = async (record) => {
      if (failSave) throw new Error("disk write failed");
      await originalSave(record);
    };
    const journal = new RestartTaskJournal({ store });
    cleanups.push(() => journal.close());

    journal.syncStandaloneQueue({
      threadId: "t-q",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/work",
      items: [
        {
          id: "q-1",
          clientUserMessageId: "c-1",
          input: [{ type: "text", text: "queued" }],
          presentationInput: null,
          sourceHostId: null,
        },
      ],
    });
    await journal.flush();

    failSave = true;
    await expect(journal.markStandaloneQueuedSubmitted("t-q", "q-1", "turn-1")).rejects.toThrow(
      "disk write failed",
    );
    // Non-required flight writes remain best-effort.
    expect(() =>
      journal.recordStandaloneFlight({
        threadId: "t-q",
        harnessId: "pi",
        isOfficial: false,
        cwd: "/work",
        turnId: "turn-2",
      }),
    ).not.toThrow();
    await journal.flush();

    // Verify AppServerHost refuses to auto-start an adopted submitted queue item while another flight delays reconciliation,
    // and passes queueItemId when a command falls back to a normal external turn.
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Math.round(Date.now() / 1_000 - process.uptime());

    const pi1 = createRestartablePiAdapter();
    const first = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", pi1.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_302,
        boot,
      }),
    });
    cleanups.push(() => stopFixture(first));

    const threadId = await startPiThread(first);
    const session1 = pi1.adapter.sessions[0]!;
    await startPiTurn(first, threadId);
    const blockerThread = await startExternalThread(first, "codexhost/pi-native", 3);
    const blockerSession = pi1.adapter.sessions[1]!;

    // Add a queued unknown slash command to verify fallback passes queueItemId before execution.
    writeRequest(first.desktopInput, {
      id: 400,
      method: "thread/queue/add",
      params: {
        threadId,
        clientUserMessageId: "c-fallback",
        input: [{ type: "text", text: "/nonexistent-command arg1" }],
      },
    });
    const added = await first.collector.waitFor((m) => m.id === 400);
    const qId = ((added.result as JsonObject).queuedSubmission as JsonObject).id as string;
    await closeFixture(first);

    // Add a second thread with an in-flight turn whose recovery we hold to delay queue reconciliation on threadId.
    const holdOtherThread = Promise.withResolvers<void>();
    const otherEntered = Promise.withResolvers<void>();
    const pi2 = createRestartablePiAdapter();
    pi2.setSnapshot(session1.initialState.nativeRef.nativeSessionId, {
      turns: [
        {
          nativeTurnRef: {
            harnessId: "pi",
            nativeSessionId: session1.initialState.nativeRef.nativeSessionId,
            nativeTurnKey: "native-q-accepted",
            formatVersion: 1,
          },
          input: [{ type: "text", text: "/nonexistent-command arg1" }],
          items: [],
          outcome: { status: "succeeded" },
        },
      ],
    });
    pi2.setSnapshot(blockerSession.initialState.nativeRef.nativeSessionId, { turns: [] });
    // Mark qId as submitted on disk (without automaticStartBlocked), and map its turnId to native-q-accepted.
    const qFile = path.join(journalDir, `${standaloneQueuedRecordId(threadId, qId)}.json`);
    const qJson = JSON.parse(readFileSync(qFile, "utf8"));
    const acceptedTurnId = hostTurnIdSchema.parse("turn-fallback-accepted");
    qJson.record.submittedTurnId = acceptedTurnId;
    writeFileSync(qFile, JSON.stringify(qJson));
    rmSync(path.join(journalDir, `${standaloneFlightRecordId(threadId)}.json`), { force: true });

    const mappingStore = new MappingStore({ directory: dataDir });
    await mappingStore.initialize();
    await mappingStore.upsertTurnMappings(hostThreadIdSchema.parse(threadId), [
      {
        hostTurnId: acceptedTurnId,
        nativeTurnRef: {
          harnessId: harnessIdSchema.parse("pi"),
          nativeSessionId: session1.initialState.nativeRef.nativeSessionId,
          nativeTurnKey: "native-q-accepted",
          formatVersion: 1,
        },
      },
    ]);
    await mappingStore.close();

    writeFileSync(
      path.join(journalDir, `${standaloneFlightRecordId(blockerThread)}.json`),
      JSON.stringify({
        formatVersion: 1,
        owner: { pid: 999_302, boot: 1 },
        record: {
          id: standaloneFlightRecordId(blockerThread),
          kind: "standalone-flight",
          threadId: blockerThread,
          harnessId: "pi",
          isOfficial: false,
          cwd: "/synthetic",
          turnId: "turn-blocker",
          startedAtMs: Date.now() - 1_000,
          resumeAttemptCount: 0,
        },
      }),
    );

    const baseOpen = pi2.openSpy.getMockImplementation()!;
    pi2.openSpy.mockImplementation(async (input) => {
      if (
        input.kind === "resume" &&
        input.nativeRef.nativeSessionId === blockerSession.initialState.nativeRef.nativeSessionId
      ) {
        otherEntered.resolve();
        await holdOtherThread.promise;
      }
      return baseOpen(input);
    });
    const second = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", pi2.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_303,
        boot,
      }),
    });
    cleanups.push(async () => {
      holdOtherThread.resolve();
      await stopFixture(second);
    });

    await otherEntered.promise;
    // Queue another message with __startIfEmpty while reconciliation is still blocked by blockerThread.
    // The already-submitted head item must NOT be auto-started!
    writeRequest(second.desktopInput, {
      id: 401,
      method: "thread/queue/add",
      params: {
        threadId,
        __codexhostStartIfEmpty: true,
        input: [{ type: "text", text: "follow-up after reconciliation" }],
      },
    });
    await second.collector.waitFor((m) => m.id === 401);
    await new Promise((r) => setTimeout(r, 60));
    const targetReopened = () =>
      pi2.reopenedSessions.find(
        (entry) =>
          entry.session.initialState.nativeRef.nativeSessionId ===
          session1.initialState.nativeRef.nativeSessionId,
      );
    expect(targetReopened()?.startedTurns ?? []).toHaveLength(0);

    // Release blockerThread -> reconciliation deletes accepted qId and auto-starts follow-up!
    holdOtherThread.resolve();
    await waitUntil(() => (targetReopened()?.startedTurns.length ?? 0) >= 1);
    expect(targetReopened()!.startedTurns).toHaveLength(1);
    expect(targetReopened()!.startedTurns[0]?.input).toEqual([
      { type: "text", text: "follow-up after reconciliation" },
    ]);
  });

  it("persists group-flight before removing group-pending, deduplicates same claim, keeps newer wake, drops pending on stop, inspects completed replies at max attempts, and checks pre-inspect relayGeneration", async () => {
    const nowIso = new Date().toISOString();
    const m1Id = randomUUID();
    const m2Id = randomUUID();
    const rMaxCompleted = randomUUID();
    const rMaxInterrupted = randomUUID();
    const rStopPending = randomUUID();
    const rPauseUnpause = randomUUID();
    const mkRoom = (roomId: string, relayPaused = false): GroupRoom => ({
      roomId,
      title: roomId,
      defaultCwd: "/synthetic",
      unmentionedPolicy: "none",
      createdAt: nowIso,
      updatedAt: nowIso,
      lastSeq: 1,
      humanEpoch: 1,
      rosterVersion: 1,
      memoryVersion: 0,
      relayPaused,
      allowAgentMentions: true,
      maxAgentHops: 4,
      pinned: false,
      members: [
        {
          memberId: m1Id,
          handle: "alice",
          displayName: "Alice",
          threadId: `t-alice-${roomId}`,
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          createdAt: nowIso,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
        {
          memberId: m2Id,
          handle: "bob",
          displayName: "Bob",
          threadId: `t-bob-${roomId}`,
          harnessId: "codex",
          status: "active",
          joinedAtSeq: 0,
          createdAt: nowIso,
          lastDeliveredSeq: 0,
          lastRosterVersion: 1,
          lastMemoryVersion: 0,
        },
      ],
    });

    // 1. Verify store ordering: save(group-flight) finishes BEFORE remove(group-pending) is called.
    const ops: string[] = [];
    const baseStore = memoryJournalStore();
    const orderedStore: RestartTaskJournalStore = {
      adopt: (filter) => baseStore.adopt(filter),
      save: async (record) => {
        await new Promise((r) => setTimeout(r, 10));
        ops.push(`save:${record.kind}`);
        await baseStore.save(record);
      },
      remove: async (id) => {
        ops.push(`remove:${id}`);
        await baseStore.remove(id);
      },
    };
    const journal1 = new RestartTaskJournal({ store: orderedStore });
    cleanups.push(() => journal1.close());
    journal1.recordGroupPending({
      roomId: "r-order",
      memberId: "m1",
      wake: {
        wakeId: "w-1",
        roomId: "r-order",
        memberId: "m1",
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
    });
    journal1.promoteGroupPendingToFlight({
      roomId: "r-order",
      memberId: "m1",
      threadId: "t-order",
      harnessId: "codex",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-1",
        roomId: "r-order",
        memberId: "m1",
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
    });
    await journal1.flush();
    expect(ops).toEqual([
      "save:group-pending",
      "save:group-flight",
      `remove:${groupPendingRecordId("r-order", "m1")}`,
    ]);

    // 2. Verify adopt() deduplicates same-claim gp+gf, keeps newer gp, and retains attemptExceeded group-flight for completed reply check.
    const crashStore = memoryJournalStore();
    await crashStore.save({
      id: groupFlightRecordId("r-same", "m1"),
      kind: "group-flight",
      roomId: "r-same",
      memberId: "m1",
      threadId: "t-same",
      harnessId: "codex",
      turnId: "turn-same",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-same",
        roomId: "r-same",
        memberId: "m1",
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 0,
      waitingForInteraction: true,
    });
    await crashStore.save({
      id: groupPendingRecordId("r-same", "m1"),
      kind: "group-pending",
      roomId: "r-same",
      memberId: "m1",
      wake: {
        wakeId: "w-same",
        roomId: "r-same",
        memberId: "m1",
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      enqueuedAtMs: Date.now() - 2_000,
    });
    await crashStore.save({
      id: groupFlightRecordId("r-newer", "m1"),
      kind: "group-flight",
      roomId: "r-newer",
      memberId: "m1",
      threadId: "t-newer",
      harnessId: "codex",
      turnId: "turn-newer",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-old",
        roomId: "r-newer",
        memberId: "m1",
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      startedAtMs: Date.now() - 2_000,
      resumeAttemptCount: 0,
    });
    await crashStore.save({
      id: groupPendingRecordId("r-newer", "m1"),
      kind: "group-pending",
      roomId: "r-newer",
      memberId: "m1",
      wake: {
        wakeId: "w-new",
        roomId: "r-newer",
        memberId: "m1",
        epoch: 2,
        hop: 0,
        relayGeneration: 0,
      },
      enqueuedAtMs: Date.now() - 500,
    });
    await crashStore.save({
      id: groupFlightRecordId("r-max-completed", "m1"),
      kind: "group-flight",
      roomId: "r-max-completed",
      memberId: "m1",
      threadId: "t-alice-r-max-completed",
      harnessId: "codex",
      turnId: "turn-max-completed",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-max-c",
        roomId: "r-max-completed",
        memberId: "m1",
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 1,
    });
    await crashStore.save({
      id: groupFlightRecordId("r-max-interrupted", "m1"),
      kind: "group-flight",
      roomId: "r-max-interrupted",
      memberId: "m1",
      threadId: "t-alice-r-max-interrupted",
      harnessId: "codex",
      turnId: "turn-max-interrupted",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-max-i",
        roomId: "r-max-interrupted",
        memberId: "m1",
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 1,
    });

    const journal2 = new RestartTaskJournal({ store: crashStore });
    cleanups.push(() => journal2.close());
    const adopted2 = await journal2.adopt();
    await journal2.flush();
    // Same-claim gp (r-same) must be dropped even though gf had waitingForInteraction=true.
    expect(adopted2.groupPending.map((p) => p.roomId)).toEqual(["r-newer"]);
    expect(adopted2.groupFlights.map((f) => f.roomId).sort()).toEqual([
      "r-max-completed",
      "r-max-interrupted",
      "r-newer",
    ]);
    expect(crashStore.records.has(groupPendingRecordId("r-same", "m1"))).toBe(false);

    // 3. Verify GroupRoomHost behavior for:
    //    - attemptExceeded completed reply is published; attemptExceeded interrupted does NOT start new Turn
    //    - stop() during flight inspection drops adopted hop: 0 groupPending
    //    - pause + unpause relay during inspectTurnOutcome suppresses commentaryFallback
    const rooms = new Map<string, GroupRoom>([
      [rMaxCompleted, mkRoom(rMaxCompleted)],
      [rMaxInterrupted, mkRoom(rMaxInterrupted)],
      [rStopPending, mkRoom(rStopPending)],
      [rPauseUnpause, mkRoom(rPauseUnpause)],
    ]);
    const messagesByRoom = new Map<string, GroupMessage[]>();
    const groupStore: GroupRoomStore = {
      listGroupRooms: async () => [...rooms.values()].map((r) => structuredClone(r)),
      getGroupRoom: async (roomId) => {
        const r = rooms.get(roomId);
        return r ? structuredClone(r) : null;
      },
      saveGroupRoom: async (room) => {
        const clone = structuredClone(room);
        rooms.set(room.roomId, clone);
        return structuredClone(clone);
      },
      deleteGroupRoom: async (roomId) => {
        rooms.delete(roomId);
      },
      appendGroupMessage: async (msg) => {
        const list = messagesByRoom.get(msg.roomId) ?? [];
        list.push(structuredClone(msg));
        messagesByRoom.set(msg.roomId, list);
        return structuredClone(msg);
      },
      readGroupMessages: async (roomId, options) => {
        const list = messagesByRoom.get(roomId) ?? [];
        const fromSeq = options?.fromSeq ?? 1;
        return {
          messages: list.filter((m) => m.seq >= fromSeq).map((m) => structuredClone(m)),
          hasMore: false,
        };
      },
      readGroupMemory: async () => "",
      writeGroupMemory: async () => undefined,
    };

    const inspectGate = Promise.withResolvers<void>();
    const inspectPauseEntered = Promise.withResolvers<void>();
    const startedThreads: string[] = [];
    const hostStore = memoryJournalStore();
    await hostStore.save({
      id: groupFlightRecordId(rMaxCompleted, m1Id),
      kind: "group-flight",
      roomId: rMaxCompleted,
      memberId: m1Id,
      threadId: `t-alice-${rMaxCompleted}`,
      harnessId: "codex",
      turnId: "turn-max-c",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-mc",
        roomId: rMaxCompleted,
        memberId: m1Id,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 1,
    });
    await hostStore.save({
      id: groupFlightRecordId(rMaxInterrupted, m1Id),
      kind: "group-flight",
      roomId: rMaxInterrupted,
      memberId: m1Id,
      threadId: `t-alice-${rMaxInterrupted}`,
      harnessId: "codex",
      turnId: "turn-max-i",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-mi",
        roomId: rMaxInterrupted,
        memberId: m1Id,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 1,
    });
    await hostStore.save({
      id: groupFlightRecordId(rPauseUnpause, m1Id),
      kind: "group-flight",
      roomId: rPauseUnpause,
      memberId: m1Id,
      threadId: `t-alice-${rPauseUnpause}`,
      harnessId: "codex",
      turnId: "turn-pause",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-pu",
        roomId: rPauseUnpause,
        memberId: m1Id,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 0,
    });
    await hostStore.save({
      id: groupPendingRecordId(rStopPending, m2Id),
      kind: "group-pending",
      roomId: rStopPending,
      memberId: m2Id,
      wake: {
        wakeId: "w-sp",
        roomId: rStopPending,
        memberId: m2Id,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      enqueuedAtMs: Date.now() - 1_000,
    });

    const hostJournal = new RestartTaskJournal({ store: hostStore });
    cleanups.push(() => hostJournal.close());
    const adoptedForHost = await hostJournal.adopt();

    const groupHost = new GroupRoomHost({
      store: groupStore,
      restartJournal: hostJournal,
      getThread: async (threadId) => ({ threadId, harnessId: "codex", cwd: "/synthetic" }),
      createThread: async () => ({ threadId: "t-new", harnessId: "codex", cwd: "/synthetic" }),
      activeTurn: () => null,
      changed: () => undefined,
      diagnose: () => undefined,
      inspectTurnOutcome: async (_threadId, _harnessId, turnId) => {
        if (turnId === "turn-max-c") {
          return { status: "completed", finalText: "Recovered completed reply at limit" };
        }
        if (turnId === "turn-max-i") {
          return { status: "interrupted" };
        }
        if (turnId === "turn-pause") {
          inspectPauseEntered.resolve();
          await inspectGate.promise;
          return { status: "completed", commentaryFallback: "Should suppress @bob" };
        }
        return { status: "interrupted" };
      },
      startTurn: async (threadId, _context, claimWake) => {
        if (!claimWake()) return null;
        startedThreads.push(threadId);
        return "new-turn";
      },
    });
    cleanups.push(() => groupHost.close());

    const recoveryPromise = groupHost.recoverRestartedTasks({
      groupFlights: adoptedForHost.groupFlights,
      groupPending: adoptedForHost.groupPending,
    });

    await inspectPauseEntered.promise;
    await groupHost.stop({ roomId: rStopPending });
    await groupHost.update({ roomId: rPauseUnpause, relayPaused: true });
    await groupHost.update({ roomId: rPauseUnpause, relayPaused: false });
    inspectGate.resolve();
    await recoveryPromise;
    await hostJournal.flush();

    // rMaxCompleted published its reply; rMaxInterrupted did NOT start a new turn; rStopPending did NOT enqueue hop:0 wake;
    // rPauseUnpause suppressed commentaryFallback.
    expect(
      (messagesByRoom.get(rMaxCompleted) ?? []).some(
        (m) => m.content === "Recovered completed reply at limit",
      ),
    ).toBe(true);
    expect(startedThreads).toEqual([]);
    expect(messagesByRoom.get(rPauseUnpause) ?? []).toHaveLength(0);
    expect(hostStore.records.has(groupFlightRecordId(rMaxCompleted, m1Id))).toBe(false);
    expect(hostStore.records.has(groupFlightRecordId(rMaxInterrupted, m1Id))).toBe(false);
  });

  it("persists submittedTurnId before execute on queued command fallback and aborts without invoking Harness on write failure", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const pi = createRestartablePiAdapter();
    (pi.adapter as { liveCommandCatalog?: boolean }).liveCommandCatalog = true;
    const baseStore = new FileRestartTaskJournalStore(journalDir);
    let failQueuedSave = false;
    let submittedAtExecute: string | undefined;
    const wrappedStore: RestartTaskJournalStore = {
      adopt: (filter) => baseStore.adopt(filter),
      remove: (id) => baseStore.remove(id),
      save: async (record) => {
        if (
          failQueuedSave &&
          record.kind === "standalone-queued" &&
          record.submittedTurnId !== undefined
        ) {
          throw new Error("queued submit persist failed");
        }
        await baseStore.save(record);
      },
      hasGroupFlightForThread: (threadId) => baseStore.hasGroupFlightForThread(threadId),
    };

    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", pi.adapter]]),
      restartTaskStore: wrappedStore,
    });
    cleanups.push(() => stopFixture(fixture));

    const threadId = await startPiThread(fixture);
    const session = pi.adapter.sessions[0]!;
    session.commands = {
      list: async () => ({ ok: true as const, value: { commands: [] } }),
      execute: async () => ({
        ok: false as const,
        error: { code: "unknownCommand", message: "none" },
      }),
    };

    // Add a queued unknown slash command (fallback branch in #beginExternalInputTurn).
    writeRequest(fixture.desktopInput, {
      id: 450,
      method: "thread/queue/add",
      params: {
        threadId,
        input: [{ type: "text", text: "/my-custom-cmd arg1" }],
      },
    });
    const addReply = await fixture.collector.waitFor((m) => m.id === 450);
    const itemId = ((addReply.result as JsonObject).queuedSubmission as JsonObject).id as string;
    const qFile = path.join(journalDir, `${standaloneQueuedRecordId(threadId, itemId)}.json`);
    await waitUntil(() => existsSync(qFile));

    const origExecute = session.execute.bind(session);
    const execCalls: string[] = [];
    session.execute = (async (command) => {
      execCalls.push(command.type);
      if (existsSync(qFile)) {
        const current = JSON.parse(readFileSync(qFile, "utf8"));
        submittedAtExecute = current.record.submittedTurnId;
      }
      return origExecute(command);
    }) as typeof session.execute;

    // 1. When markStandaloneQueuedSubmitted fails, thread/queue/start rejects BEFORE calling session.execute and keeps item.
    failQueuedSave = true;
    writeRequest(fixture.desktopInput, {
      id: 451,
      method: "thread/queue/start",
      params: { threadId, queuedSubmissionId: itemId },
    });
    const failReply = await fixture.collector.waitFor((m) => m.id === 451);
    expect(failReply).toHaveProperty("error");
    expect(execCalls).toEqual([]);

    // 2. Retry after write recovers -> fallback passes queueItemId and writes submittedTurnId BEFORE session.execute!
    failQueuedSave = false;
    writeRequest(fixture.desktopInput, {
      id: 452,
      method: "thread/queue/start",
      params: { threadId, queuedSubmissionId: itemId },
    });
    const okReply = await fixture.collector.waitFor((m) => m.id === 452);
    expect(okReply).not.toHaveProperty("error");
    expect(execCalls).toEqual(["turn.start"]);
    expect(typeof submittedAtExecute).toBe("string");
    expect(submittedAtExecute!.length).toBeGreaterThan(0);
  });
});

describe("CodeRabbit PR #1840 round 3 regression coverage", () => {
  it("does not copy unconfirmed submittedTurnId during concurrent syncStandaloneQueue when required write fails", async () => {
    const store = memoryJournalStore();
    const saveGate = Promise.withResolvers<void>();
    let gateArmed = true;
    const origSave = store.save.bind(store);
    store.save = async (record) => {
      if (
        gateArmed &&
        record.kind === "standalone-queued" &&
        record.submittedTurnId !== undefined
      ) {
        await saveGate.promise;
        throw new Error("disk full");
      }
      await origSave(record);
    };
    const journal = new RestartTaskJournal({ store });
    cleanups.push(() => journal.close());

    journal.syncStandaloneQueue({
      threadId: "t-q-race",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/work",
      items: [
        {
          id: "item-1",
          clientUserMessageId: "c-1",
          input: [{ type: "text", text: "first" }],
          presentationInput: null,
          sourceHostId: null,
        },
      ],
    });
    await journal.flush();

    const markPromise = journal.markStandaloneQueuedSubmitted("t-q-race", "item-1", "turn-failed");
    // While markStandaloneQueuedSubmitted is in flight, syncStandaloneQueue runs with a second queued item.
    journal.syncStandaloneQueue({
      threadId: "t-q-race",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/work",
      items: [
        {
          id: "item-1",
          clientUserMessageId: "c-1",
          input: [{ type: "text", text: "first" }],
          presentationInput: null,
          sourceHostId: null,
        },
        {
          id: "item-2",
          clientUserMessageId: "c-2",
          input: [{ type: "text", text: "second" }],
          presentationInput: null,
          sourceHostId: null,
        },
      ],
    });
    saveGate.resolve();
    await expect(markPromise).rejects.toThrow("disk full");
    await journal.flush();

    const saved = store.records.get(standaloneQueuedRecordId("t-q-race", "item-1"));
    expect(saved?.kind).toBe("standalone-queued");
    if (saved?.kind === "standalone-queued") {
      expect(saved.submittedTurnId).toBeUndefined();
    }

    // Subsequent syncs also must not retain the failed submittedTurnId.
    gateArmed = false;
    journal.syncStandaloneQueue({
      threadId: "t-q-race",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/work",
      pausedReason: "interrupted",
      items: [
        {
          id: "item-1",
          clientUserMessageId: "c-1",
          input: [{ type: "text", text: "first" }],
          presentationInput: null,
          sourceHostId: null,
        },
      ],
    });
    await journal.flush();
    const afterResync = store.records.get(standaloneQueuedRecordId("t-q-race", "item-1"));
    expect(afterResync?.kind).toBe("standalone-queued");
    if (afterResync?.kind === "standalone-queued") {
      expect(afterResync.submittedTurnId).toBeUndefined();
    }
  });

  it("serializes FileRestartTaskJournalStore.adopt by task ID across formal file and stale claims", async () => {
    const dir = tempDirectory();
    const id = standaloneFlightRecordId("t-concurrent-adopt");
    const formalPath = path.join(dir, `${id}.json`);
    const staleClaimPath = path.join(dir, `${id}.json.claim-999999`);
    const payload = JSON.stringify({
      formatVersion: 1,
      owner: { pid: 999_999, boot: 1 },
      record: {
        id,
        kind: "standalone-flight",
        threadId: "t-concurrent-adopt",
        harnessId: "pi",
        isOfficial: false,
        cwd: "/work",
        turnId: "turn-1",
        startedAtMs: Date.now() - 1_000,
        resumeAttemptCount: 0,
      },
    });
    writeFileSync(formalPath, payload);
    writeFileSync(staleClaimPath, payload);

    const storeA = new FileRestartTaskJournalStore(dir);
    const storeB = new FileRestartTaskJournalStore(dir);
    const [adoptedA, adoptedB] = await Promise.all([storeA.adopt(), storeB.adopt()]);
    expect(adoptedA.length + adoptedB.length).toBe(1);
    expect(existsSync(staleClaimPath)).toBe(false);
    expect(existsSync(`${formalPath}.adopt-lock`)).toBe(false);
  });

  it("indexes adopted groupPending records so removeGroupPendingByRoom deletes them from store", async () => {
    const store = memoryJournalStore();
    const roomId = "room-adopted-stop";
    const memberId = "member-1";
    await store.save({
      id: groupPendingRecordId(roomId, memberId),
      kind: "group-pending",
      roomId,
      memberId,
      wake: {
        wakeId: "w-1",
        roomId,
        memberId,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      enqueuedAtMs: Date.now() - 500,
    });
    const journal = new RestartTaskJournal({ store });
    cleanups.push(() => journal.close());
    const adopted = await journal.adopt();
    expect(adopted.groupPending).toHaveLength(1);

    journal.removeGroupPendingByRoom(roomId);
    await journal.flush();
    expect(store.records.has(groupPendingRecordId(roomId, memberId))).toBe(false);
  });

  it("preserves groupFlight on inspection failure at max resume attempts and avoids duplicate recovery on handoff crash", async () => {
    const rooms = new Map<string, GroupRoom>();
    const messages = new Map<string, GroupMessage[]>();
    const groupStore: GroupRoomStore = {
      listGroupRooms: async () => [...rooms.values()],
      getGroupRoom: async (id) => rooms.get(id) ?? null,
      saveGroupRoom: async (room) => {
        rooms.set(room.roomId, structuredClone(room));
        return room;
      },
      deleteGroupRoom: async (id) => rooms.delete(id),
      appendGroupMessage: async (msg) => {
        const list = messages.get(msg.roomId) ?? [];
        list.push(structuredClone(msg));
        messages.set(msg.roomId, list);
        return msg;
      },
      readGroupMessages: async (id, opts = {}) => ({
        messages: (messages.get(id) ?? []).filter((m) => m.seq >= (opts.fromSeq ?? 1)),
        hasMore: false,
      }),
      readGroupMemory: async () => "",
      writeGroupMemory: async () => undefined,
    };

    const rLimit = randomUUID();
    const rHandoff = randomUUID();
    const mId = randomUUID();
    const nowIso = new Date().toISOString();
    const makeRoom = (roomId: string, threadId: string): GroupRoom =>
      groupRoomSchema.parse({
        roomId,
        title: roomId,
        defaultCwd: "/synthetic",
        unmentionedPolicy: "none",
        members: [
          {
            memberId: mId,
            handle: "alice",
            displayName: "Alice",
            harnessId: harnessIdSchema.parse("codex"),
            threadId: hostThreadIdSchema.parse(threadId),
            status: "active",
            joinedAtSeq: 0,
            createdAt: nowIso,
            lastDeliveredSeq: 0,
            lastMemoryVersion: 0,
            lastRosterVersion: 1,
          },
        ],
        allowAgentMentions: true,
        relayPaused: false,
        maxAgentHops: 4,
        pinned: false,
        humanEpoch: 1,
        lastSeq: 1,
        memoryVersion: 0,
        rosterVersion: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });
    rooms.set(rLimit, makeRoom(rLimit, "t-limit"));
    rooms.set(rHandoff, makeRoom(rHandoff, "t-handoff"));

    const store = memoryJournalStore();
    await store.save({
      id: groupFlightRecordId(rLimit, mId),
      kind: "group-flight",
      roomId: rLimit,
      memberId: mId,
      threadId: "t-limit",
      harnessId: "codex",
      turnId: "turn-limit",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-limit",
        roomId: rLimit,
        memberId: mId,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 1,
    });
    // Simulate a crash after recordGroupPending succeeded but before old groupFlight was removed.
    await store.save({
      id: groupFlightRecordId(rHandoff, mId),
      kind: "group-flight",
      roomId: rHandoff,
      memberId: mId,
      threadId: "t-handoff",
      harnessId: "codex",
      turnId: "turn-handoff-old",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-old",
        roomId: rHandoff,
        memberId: mId,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      startedAtMs: Date.now() - 2_000,
      resumeAttemptCount: 0,
    });
    await store.save({
      id: groupPendingRecordId(rHandoff, mId),
      kind: "group-pending",
      roomId: rHandoff,
      memberId: mId,
      wake: {
        wakeId: "w-new",
        resumedFromWakeId: "w-old",
        roomId: rHandoff,
        memberId: mId,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
        restartResumeAttempt: 1,
        restartPreviousDeliveredSeq: 0,
      },
      enqueuedAtMs: Date.now() - 500,
    });

    const journal = new RestartTaskJournal({ store });
    cleanups.push(() => journal.close());
    const adopted = await journal.adopt();
    expect(adopted.groupFlights.map((f) => f.roomId)).toEqual([rLimit]);
    expect(adopted.groupPending.map((p) => p.roomId)).toEqual([rHandoff]);
    await journal.flush();
    expect(store.records.has(groupFlightRecordId(rHandoff, mId))).toBe(false);

    const started: string[] = [];
    const groupHost = new GroupRoomHost({
      store: groupStore,
      restartJournal: journal,
      getThread: async (threadId) => ({
        threadId: hostThreadIdSchema.parse(threadId),
        harnessId: harnessIdSchema.parse("codex"),
        cwd: "/synthetic",
      }),
      createThread: async () => ({ threadId: hostThreadIdSchema.parse("t-new") }),
      activeTurn: () => null,
      changed: () => undefined,
      diagnose: () => undefined,
      inspectTurnOutcome: async (threadId) => {
        if (threadId === "t-limit") throw new Error("transient thread/items/list error");
        return { status: "interrupted" };
      },
      startTurn: async (threadId, _ctx, claimWake) => {
        if (!claimWake()) return null;
        started.push(threadId);
        return "turn-resumed-once";
      },
    });
    cleanups.push(() => groupHost.close());

    await groupHost.recoverRestartedTasks({
      groupFlights: adopted.groupFlights,
      groupPending: adopted.groupPending,
    });
    await waitUntil(() => started.length === 1);
    await journal.flush();

    expect(started).toEqual(["t-handoff"]);
    expect(store.records.has(groupFlightRecordId(rLimit, mId))).toBe(true);
    expect(messages.get(rHandoff) ?? []).toHaveLength(0);
  });

  it("does not block remote watch reads or pending deliveries while local ownsThread() is pending, and enforces watch deadline during auto-resume", async () => {
    vi.useFakeTimers();
    const watchStore = memoryWatchStore();
    const remoteReadGate = Promise.withResolvers<void>();
    const ownsGate = Promise.withResolvers<boolean>();
    const sent: ThreadSendInput[] = [];
    const read = vi.fn(async ({ threadId }: { threadId: string }) => ({
      threadId,
      harnessId: "pi" as const,
      status: "completed" as const,
      turn: { turnId: "t-1", status: "completed" as const },
      progress: [],
      result: { availability: "available" as const },
    }));
    const send = vi.fn(async (input: ThreadSendInput) => {
      sent.push(input);
      return {
        threadId: input.threadId,
        turnId: "notify-1",
        harnessId: "codex" as const,
        status: "running" as const,
        next: { read: "read", wait: "wait" },
      };
    });

    // Seed one remote watch, one local watch, and one pendingDelivery watch.
    await watchStore.save({
      id: "w-local",
      threadId: "local-child",
      notifyThreadId: "parent",
      timeoutMs: 60_000,
      registeredAt: new Date(Date.now() - 1_000).toISOString(),
      deadline: Date.now() + 60_000,
      state: "watching",
    });
    await watchStore.save({
      id: "w-remote",
      threadId: "remote-child",
      hostId: "remote-peer:peer-1",
      notifyThreadId: "parent",
      timeoutMs: 60_000,
      registeredAt: new Date(Date.now() - 1_000).toISOString(),
      deadline: Date.now() + 60_000,
      state: "watching",
    });
    await watchStore.save({
      id: "w-deliver",
      threadId: "done-child",
      notifyThreadId: "parent-done",
      timeoutMs: 60_000,
      registeredAt: new Date(Date.now() - 1_000).toISOString(),
      deadline: Date.now() + 60_000,
      state: "pendingDelivery",
      outcome: "completed",
      deliveryDeadline: Date.now() + 60_000,
    });

    const remoteReads: string[] = [];
    const registry = new DelegationControlRegistry({
      watchStore,
      watchOptions: { pollIntervalMs: 500, remotePollIntervalMs: 500 },
      remotePeer: {
        listHosts: async () => ({ hosts: [] }),
        call: async (request) => {
          const tid = String((request.input as JsonObject).threadId);
          remoteReads.push(tid);
          await remoteReadGate.promise;
          return {
            threadId: tid,
            harnessId: "pi",
            status: "running",
            progress: [],
            result: { availability: "pending" },
          };
        },
      },
    });
    cleanups.push(() => registry.close());

    const pendingAdoption = Promise.withResolvers<void>();
    let autoResumingLocal = true;
    registry.register({
      listHarnesses: async () => ({ harnesses: ["pi"] }),
      inspect: async () => {
        throw new Error("unused");
      },
      start: async () => {
        throw new Error("unused");
      },
      send,
      cancel: async () => {
        throw new Error("unused");
      },
      read,
      wait: async () => {
        throw new Error("unused");
      },
      answer: async () => {
        throw new Error("unused");
      },
      list: async () => ({ threads: [], nextCursor: null }),
      canHandleStart: () => false,
      ownsThread: (id) => (id === "local-child" ? ownsGate.promise : false),
      whenRestartAdoptionSettled: () => pendingAdoption.promise,
    });
    registry.register({
      listHarnesses: async () => ({ harnesses: ["codex"] }),
      inspect: async () => {
        throw new Error("unused");
      },
      start: async () => {
        throw new Error("unused");
      },
      send,
      cancel: async () => {
        throw new Error("unused");
      },
      read,
      wait: async () => {
        throw new Error("unused");
      },
      answer: async () => {
        throw new Error("unused");
      },
      list: async () => ({ threads: [], nextCursor: null }),
      canHandleStart: () => false,
      ownsThread: (id) => id === "local-child" || id === "parent" || id === "parent-done",
      isRestartResuming: (id) => id === "local-child" && autoResumingLocal,
    });

    // Tick while pending registration's ownsThread() is stalled: remote read and pendingDelivery must NOT block!
    await vi.advanceTimersByTimeAsync(500);
    expect(remoteReads).toEqual(["remote-child"]);
    expect(sent.some((s) => s.threadId === "parent-done")).toBe(true);
    expect(read.mock.calls.some(([arg]) => arg.threadId === "local-child")).toBe(false);

    // Even once ownsThread resolves false and adoption settles, while autoResumingLocal=true:
    // before deadline, read is suppressed; once deadline passes, timedOut fires!
    ownsGate.resolve(false);
    pendingAdoption.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(read.mock.calls.some(([arg]) => arg.threadId === "local-child")).toBe(false);
    expect(sent.some((s) => s.threadId === "parent")).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    const parentNotice = sent.find((s) => s.threadId === "parent");
    expect(parentNotice).toBeDefined();
    expect(parseThreadWatchNotice(parentNotice!.message)).toMatchObject([
      { threadId: "local-child", label: "local-child", outcome: "timedOut" },
    ]);
    remoteReadGate.resolve();
  });

  it("preserves external queue and submittedTurnId when Harness plugin is unavailable at restart", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const pi = createRestartablePiAdapter();
    const fixture1 = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", pi.adapter]]),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_401,
        boot: Math.round(Date.now() / 1_000 - uptime()),
      }),
    });
    cleanups.push(() => stopFixture(fixture1));

    const threadId = await startPiThread(fixture1);
    await startPiTurn(fixture1, threadId);

    writeRequest(fixture1.desktopInput, {
      id: 501,
      method: "thread/queue/add",
      params: { threadId, input: [{ type: "text", text: "queued while harness missing later" }] },
    });
    const addRes = await fixture1.collector.waitFor((m) => m.id === 501);
    const itemId = ((addRes.result as JsonObject).queuedSubmission as JsonObject).id as string;
    const qFile = path.join(journalDir, `${standaloneQueuedRecordId(threadId, itemId)}.json`);
    await waitUntil(() => existsSync(qFile));
    fixture1.host.close();
    await fixture1.running;

    // Manually record submittedTurnId on disk as if Host exited mid-submit.
    const persisted = JSON.parse(readFileSync(qFile, "utf8"));
    persisted.record.submittedTurnId = "turn-submitted-before-crash";
    writeFileSync(qFile, JSON.stringify(persisted));

    // Restart Host WITHOUT the "pi" adapter (resolved.kind === "error").
    const fixture2 = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map(),
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_402,
        boot: Math.round(Date.now() / 1_000 - uptime()),
      }),
    });
    cleanups.push(() => stopFixture(fixture2));

    await waitUntil(() => existsSync(qFile));
    await new Promise((r) => setTimeout(r, 100));
    expect(existsSync(qFile)).toBe(true);
    const preserved = JSON.parse(readFileSync(qFile, "utf8"));
    expect(preserved.record.submittedTurnId).toBe("turn-submitted-before-crash");
  });

  it("does not remove concurrent official Turn B standalone-flight when Turn A turn/completed finishes closing a question", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Math.round(Date.now() / 1_000 - uptime());
    const officialThreadId = "official-concurrent-turns";
    const sfFile = path.join(journalDir, `${standaloneFlightRecordId(officialThreadId)}.json`);
    let officialStdout!: PassThrough;

    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      restartTaskStore: new FileRestartTaskJournalStore(journalDir, undefined, {
        pid: 999_403,
        boot,
      }),
      createOfficialConnection: () => {
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        officialStdout = stdout;
        const stderr = new PassThrough();
        const closed = Promise.withResolvers<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>();
        let buffer = "";
        stdin.on("data", (chunk: Buffer) => {
          buffer += chunk.toString("utf8");
          let nl: number;
          while ((nl = buffer.indexOf("\n")) >= 0) {
            const msg = JSON.parse(buffer.slice(0, nl)) as JsonObject;
            buffer = buffer.slice(nl + 1);
            if (typeof msg.method === "string" && "id" in msg) {
              if (msg.method === "initialize") {
                stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
              } else if (msg.method === "thread/start") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: { thread: { id: officialThreadId, cwd: "/synthetic" } },
                  })}\n`,
                );
              } else if (msg.method === "turn/start") {
                stdout.write(
                  `${JSON.stringify({
                    id: msg.id,
                    result: { turn: { id: "turn-A", status: "inProgress" } },
                  })}\n`,
                );
              } else {
                stdout.write(`${JSON.stringify({ id: msg.id, result: {} })}\n`);
              }
            }
          }
        });
        const finish = () => {
          stdin.end();
          stdout.end();
          closed.resolve({ code: 0, signal: null });
        };
        return {
          stdin,
          stdout,
          stderr,
          closed: closed.promise,
          close: finish,
          stopProcess: async () => finish(),
        };
      },
    });
    cleanups.push(() => stopFixture(fixture));
    await fixture.ready;

    writeRequest(fixture.desktopInput, {
      id: 601,
      method: "thread/start",
      params: { cwd: "/synthetic" },
    });
    await fixture.collector.waitFor((m) => m.id === 601);

    // Start Turn A and Turn B sequentially on the official stream where Turn A completes then Turn B starts.
    officialStdout.write(
      `${JSON.stringify({
        method: "turn/started",
        params: { threadId: officialThreadId, turn: { id: "turn-A" } },
      })}\n`,
    );
    await waitUntil(
      () =>
        existsSync(sfFile) && JSON.parse(readFileSync(sfFile, "utf8")).record.turnId === "turn-A",
    );

    // Simulate Turn B overwriting the standalone-flight before Turn A's turn/completed runs removeStandaloneFlight.
    officialStdout.write(
      `${JSON.stringify({
        method: "turn/started",
        params: { threadId: officialThreadId, turn: { id: "turn-B" } },
      })}\n`,
    );
    await waitUntil(() => JSON.parse(readFileSync(sfFile, "utf8")).record.turnId === "turn-B");

    officialStdout.write(
      `${JSON.stringify({
        method: "turn/completed",
        params: { threadId: officialThreadId, turn: { id: "turn-A", status: "completed" } },
      })}\n`,
    );
    await new Promise((r) => setTimeout(r, 80));
    expect(existsSync(sfFile)).toBe(true);
    expect(JSON.parse(readFileSync(sfFile, "utf8")).record.turnId).toBe("turn-B");
  });
});

describe("CodeRabbit PR #1840 round 4 regression coverage", () => {
  it("does not record standalone-flight before queued turn execute and passes queueItemId when sending from a busy thread", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const pi = createRestartablePiAdapter();
    const baseStore = new FileRestartTaskJournalStore(journalDir);
    let failQueuedMark = false;
    let flightExistsAtExecute = false;
    let queuedSubmittedAtExecute: string | undefined;
    const wrappedStore: RestartTaskJournalStore = {
      adopt: (filter) => baseStore.adopt(filter),
      remove: (id) => baseStore.remove(id),
      save: async (record) => {
        if (
          failQueuedMark &&
          record.kind === "standalone-queued" &&
          record.submittedTurnId !== undefined
        ) {
          throw new Error("queued commit mark failed");
        }
        await baseStore.save(record);
      },
      hasGroupFlightForThread: (threadId) => baseStore.hasGroupFlightForThread(threadId),
    };

    const fixture = createFixture({
      mappingStoreDirectory: dataDir,
      externalAdapters: new Map([["pi", pi.adapter]]),
      restartTaskStore: wrappedStore,
    });
    cleanups.push(() => stopFixture(fixture));

    const threadId = await startPiThread(fixture);
    const session = pi.adapter.sessions[0]!;
    const sfFile = path.join(journalDir, `${standaloneFlightRecordId(threadId)}.json`);

    // 1. Queued start when markStandaloneQueuedSubmitted fails must NOT leave a standalone-flight.
    writeRequest(fixture.desktopInput, {
      id: 701,
      method: "thread/queue/add",
      params: { threadId, input: [{ type: "text", text: "queued-first" }] },
    });
    const qAdd1 = await fixture.collector.waitFor((m) => m.id === 701);
    const q1Id = ((qAdd1.result as JsonObject).queuedSubmission as JsonObject).id as string;
    const q1File = path.join(journalDir, `${standaloneQueuedRecordId(threadId, q1Id)}.json`);
    await waitUntil(() => existsSync(q1File));

    failQueuedMark = true;
    writeRequest(fixture.desktopInput, {
      id: 702,
      method: "thread/queue/start",
      params: { threadId, queuedSubmissionId: q1Id },
    });
    const qFail = await fixture.collector.waitFor((m) => m.id === 702);
    expect(qFail).toHaveProperty("error");
    await new Promise((r) => setTimeout(r, 40));
    expect(existsSync(sfFile)).toBe(false);

    // 2. When mark succeeds, flight is NOT written before session.execute, only after execute succeeds.
    failQueuedMark = false;
    const origExecute = session.execute.bind(session);
    session.execute = (async (command) => {
      if (command.type === "turn.start") {
        flightExistsAtExecute = existsSync(sfFile);
        if (existsSync(q1File)) {
          queuedSubmittedAtExecute = JSON.parse(readFileSync(q1File, "utf8")).record
            .submittedTurnId;
        }
      }
      return origExecute(command);
    }) as typeof session.execute;

    writeRequest(fixture.desktopInput, {
      id: 703,
      method: "thread/queue/start",
      params: { threadId, queuedSubmissionId: q1Id },
    });
    const qOk = await fixture.collector.waitFor((m) => m.id === 703);
    expect(qOk).not.toHaveProperty("error");
    expect(flightExistsAtExecute).toBe(false);
    expect(typeof queuedSubmittedAtExecute).toBe("string");
    await waitUntil(() => existsSync(sfFile));

    // 3. Busy thread codexhost/thread/queue/send-now falling back to replacement Turn must pass item.id so markStandaloneQueuedSubmitted runs.
    // Default FakeHarnessSession has steer unsupported, so steering interrupts the active Turn and starts a replacement Turn.
    writeRequest(fixture.desktopInput, {
      id: 704,
      method: "thread/queue/add",
      params: { threadId, input: [{ type: "text", text: "queued-send-now" }] },
    });
    const qAdd2 = await fixture.collector.waitFor((m) => m.id === 704);
    const q2Id = ((qAdd2.result as JsonObject).queuedSubmission as JsonObject).id as string;
    const q2File = path.join(journalDir, `${standaloneQueuedRecordId(threadId, q2Id)}.json`);
    await waitUntil(() => existsSync(q2File));

    let q2SubmittedSeen = false;
    const prevExec = session.execute.bind(session);
    session.execute = (async (command) => {
      if (command.type === "turn.start" && existsSync(q2File)) {
        const current = JSON.parse(readFileSync(q2File, "utf8"));
        q2SubmittedSeen = typeof current.record.submittedTurnId === "string";
      }
      const res = await prevExec(command);
      if (command.type === "turn.cancel" && res.ok) {
        queueMicrotask(() => session.completeCancellation());
      }
      return res;
    }) as typeof session.execute;

    writeRequest(fixture.desktopInput, {
      id: 705,
      method: "codexhost/thread/queue/send-now",
      params: { threadId, itemId: q2Id },
    });
    const sendNowReply = await fixture.collector.waitFor((m) => m.id === 705);
    expect(sendNowReply).not.toHaveProperty("error");
    expect(q2SubmittedSeen).toBe(true);
  });

  it("keeps pollIntervalMs bounded delay for expired local watches and avoids duplicate in-flight ownsThread calls", async () => {
    vi.useFakeTimers();
    const watchStore = memoryWatchStore();
    await watchStore.save({
      id: "w-expired-grace",
      threadId: "t-grace",
      notifyThreadId: "parent",
      timeoutMs: 1_000,
      registeredAt: new Date(Date.now() - 5_000).toISOString(),
      deadline: Date.now() - 1_000,
      state: "watching",
    });

    const readCalls: number[] = [];
    const read = vi.fn(async () => {
      readCalls.push(Date.now());
      throw new Error("transient read failure during restore grace");
    });
    const send = vi.fn(async (input: ThreadSendInput) => ({
      threadId: input.threadId,
      turnId: "n-1",
      harnessId: "codex" as const,
      status: "running" as const,
      next: { read: "read", wait: "wait" },
    }));

    const ownsGate = Promise.withResolvers<boolean>();
    const ownsThread = vi.fn(() => ownsGate.promise);
    const service = new DelegationWatchService(
      { read, send },
      {
        store: watchStore,
        pollIntervalMs: 500,
        restoreGraceMs: 60_000,
        isRestartAdoptionPending: () => ownsThread(),
      },
    );
    cleanups.push(() => service.close());

    // While ownsThread is in flight across multiple ticks, ownsThread must only be called once.
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ownsThread).toHaveBeenCalledTimes(1);
    expect(readCalls).toHaveLength(0);

    ownsGate.resolve(false);
    await vi.advanceTimersByTimeAsync(1_600);
    // Expired watch in grace window must poll at ~pollIntervalMs (500ms), NOT spin at 0ms!
    expect(readCalls.length).toBeGreaterThanOrEqual(2);
    expect(readCalls.length).toBeLessThanOrEqual(6);
  });

  it("clears resuming marker on stop for superseded pending, keeps unverified flight on inspection failure at attempt 0, and preserves follow-up group-pending during resume handoff", async () => {
    const nowIso = new Date().toISOString();
    const rooms = new Map<string, GroupRoom>();
    const messages = new Map<string, GroupMessage[]>();
    const groupStore: GroupRoomStore = {
      listGroupRooms: async () => [...rooms.values()],
      getGroupRoom: async (id) => rooms.get(id) ?? null,
      saveGroupRoom: async (room) => {
        const copy = structuredClone(room);
        rooms.set(room.roomId, copy);
        return copy;
      },
      deleteGroupRoom: async (id) => rooms.delete(id),
      appendGroupMessage: async (msg) => {
        const list = messages.get(msg.roomId) ?? [];
        list.push(structuredClone(msg));
        messages.set(msg.roomId, list);
        return msg;
      },
      readGroupMessages: async (id, opts = {}) => ({
        messages: (messages.get(id) ?? []).filter((m) => m.seq >= (opts.fromSeq ?? 1)),
        hasMore: false,
      }),
      readGroupMemory: async () => "",
      writeGroupMemory: async () => undefined,
    };

    const mkRoom = (roomId: string, memberId: string, threadId: string) =>
      groupRoomSchema.parse({
        roomId,
        title: roomId,
        defaultCwd: "/synthetic",
        unmentionedPolicy: "none",
        members: [
          {
            memberId,
            handle: "alice",
            displayName: "Alice",
            harnessId: "codex",
            threadId,
            status: "active",
            joinedAtSeq: 0,
            createdAt: nowIso,
            lastDeliveredSeq: 0,
            lastMemoryVersion: 0,
            lastRosterVersion: 1,
          },
        ],
        allowAgentMentions: true,
        relayPaused: false,
        maxAgentHops: 4,
        pinned: false,
        humanEpoch: 1,
        lastSeq: 1,
        memoryVersion: 0,
        rosterVersion: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

    const rStop = randomUUID();
    const rInspectFail = randomUUID();
    const rDual = randomUUID();
    const mId = randomUUID();
    rooms.set(rStop, mkRoom(rStop, mId, "t-stop"));
    rooms.set(rInspectFail, mkRoom(rInspectFail, mId, "t-inspect-fail"));
    rooms.set(rDual, mkRoom(rDual, mId, "t-dual"));

    const store = memoryJournalStore();
    // 1. Superseded flight + resume pending for rStop (stop() will cancel rStop before pending runs).
    await store.save({
      id: groupFlightRecordId(rStop, mId),
      kind: "group-flight",
      roomId: rStop,
      memberId: mId,
      threadId: "t-stop",
      harnessId: "codex",
      turnId: "turn-stop-old",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-stop-old",
        roomId: rStop,
        memberId: mId,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      startedAtMs: Date.now() - 2_000,
      resumeAttemptCount: 0,
    });
    await store.save({
      id: groupResumePendingRecordId(rStop, mId),
      kind: "group-pending",
      roomId: rStop,
      memberId: mId,
      wake: {
        wakeId: "w-stop-new",
        resumedFromWakeId: "w-stop-old",
        roomId: rStop,
        memberId: mId,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
        restartResumeAttempt: 1,
        restartPreviousDeliveredSeq: 0,
      },
      enqueuedAtMs: Date.now() - 500,
    });
    // 2. Flight with resumeAttemptCount: 0 whose inspection fails.
    await store.save({
      id: groupFlightRecordId(rInspectFail, mId),
      kind: "group-flight",
      roomId: rInspectFail,
      memberId: mId,
      threadId: "t-inspect-fail",
      harnessId: "codex",
      turnId: "turn-inspect-0",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-if",
        roomId: rInspectFail,
        memberId: mId,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
      },
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 0,
    });
    // 3. Flight (msg 1) + independent follow-up pending (msg 2) for same member in rDual.
    await store.save({
      id: groupFlightRecordId(rDual, mId),
      kind: "group-flight",
      roomId: rDual,
      memberId: mId,
      threadId: "t-dual",
      harnessId: "codex",
      turnId: "turn-dual-1",
      previousDeliveredSeq: 0,
      wake: {
        wakeId: "w-dual-1",
        roomId: rDual,
        memberId: mId,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
        triggerSeq: 1,
      },
      startedAtMs: Date.now() - 2_000,
      resumeAttemptCount: 0,
    });
    await store.save({
      id: groupPendingRecordId(rDual, mId),
      kind: "group-pending",
      roomId: rDual,
      memberId: mId,
      wake: {
        wakeId: "w-dual-2",
        roomId: rDual,
        memberId: mId,
        epoch: 1,
        hop: 0,
        relayGeneration: 0,
        triggerSeq: 2,
      },
      enqueuedAtMs: Date.now() - 500,
    });

    const journal = new RestartTaskJournal({ store });
    cleanups.push(() => journal.close());
    const adopted = await journal.adopt();
    expect(journal.isResuming("t-stop")).toBe(true);

    const inspectGate = Promise.withResolvers<void>();
    const startedThreads: string[] = [];
    const groupHost = new GroupRoomHost({
      store: groupStore,
      restartJournal: journal,
      getThread: async (threadId) => ({
        threadId: hostThreadIdSchema.parse(threadId),
        harnessId: harnessIdSchema.parse("codex"),
        cwd: "/synthetic",
      }),
      createThread: async () => ({ threadId: hostThreadIdSchema.parse("t-unused") }),
      activeTurn: () => null,
      changed: () => undefined,
      diagnose: () => undefined,
      inspectTurnOutcome: async (threadId) => {
        if (threadId === "t-inspect-fail") {
          await inspectGate.promise;
          throw new Error("inspection error");
        }
        return { status: "interrupted" };
      },
      startTurn: async (threadId, _ctx, claimWake) => {
        if (threadId === "t-dual") {
          // Verify follow-up group-pending on disk was NOT overwritten by resume handoff!
          expect(store.records.has(groupPendingRecordId(rDual, mId))).toBe(true);
          expect(store.records.has(groupResumePendingRecordId(rDual, mId))).toBe(true);
        }
        if (!claimWake()) return null;
        startedThreads.push(threadId);
        return `turn-${startedThreads.length}`;
      },
    });
    cleanups.push(() => groupHost.close());

    const recoveryPromise = groupHost.recoverRestartedTasks({
      groupFlights: adopted.groupFlights,
      groupPending: adopted.groupPending,
      ...(adopted.supersededGroupThreadIds
        ? { supersededGroupThreadIds: adopted.supersededGroupThreadIds }
        : {}),
    });
    // Stop rStop while t-inspect-fail is still inspecting -> clears t-stop resuming marker even without matchingFlight!
    await groupHost.stop({ roomId: rStop });
    inspectGate.resolve();
    await recoveryPromise;
    await waitUntil(() => startedThreads.includes("t-dual"));
    await journal.flush();

    expect(journal.isResuming("t-stop")).toBe(false);
    // Inspection failure at attempt 0 must keep original flight and NOT replace it with a resume wake.
    expect(startedThreads).not.toContain("t-inspect-fail");
    expect(store.records.has(groupFlightRecordId(rInspectFail, mId))).toBe(true);
    expect(store.records.has(groupResumePendingRecordId(rInspectFail, mId))).toBe(false);
  });

  it("isolates per-task adopt lock errors so earlier and subsequent tasks still adopt", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Date.now() - Math.floor(uptime() * 1000);
    const deadStore = new FileRestartTaskJournalStore(journalDir, undefined, {
      pid: 999_901,
      boot,
    });
    const aId = standaloneFlightRecordId("t-ok-a");
    const bId = standaloneFlightRecordId("t-err-b");
    const cId = standaloneFlightRecordId("t-ok-c");
    await deadStore.save({
      id: aId,
      kind: "standalone-flight",
      threadId: "t-ok-a",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/tmp",
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 0,
    });
    await deadStore.save({
      id: bId,
      kind: "standalone-flight",
      threadId: "t-err-b",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/tmp",
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 0,
    });
    await deadStore.save({
      id: cId,
      kind: "standalone-flight",
      threadId: "t-ok-c",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/tmp",
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 0,
    });

    // Make bId's adopt-lock a directory so reading it throws EISDIR (non-ENOENT error).
    mkdirSync(path.join(journalDir, `${bId}.json.adopt-lock`), { recursive: true });
    const errors: unknown[] = [];
    const liveStore = new FileRestartTaskJournalStore(journalDir, (err) => errors.push(err), {
      pid: 999_902,
      boot,
    });
    const adopted = await liveStore.adopt();
    expect(adopted.map((r) => r.threadId).sort()).toEqual(["t-ok-a", "t-ok-c"]);
    expect(errors.length).toBeGreaterThanOrEqual(1);
    expect(existsSync(path.join(journalDir, `${bId}.json.adopt-lock`))).toBe(true);
  });

  it("does not remove a live adopt lock during stale reclamation and reclaims uncontested dead locks", async () => {
    const dataDir = tempDirectory();
    const journalDir = defaultRestartTaskJournalDirectory({ CODEXHOST_DATA_DIR: dataDir });
    const boot = Date.now() - Math.floor(uptime() * 1000);
    const deadStore = new FileRestartTaskJournalStore(journalDir, undefined, {
      pid: 999_903,
      boot,
    });
    const id = standaloneFlightRecordId("t-stale-lock");
    await deadStore.save({
      id,
      kind: "standalone-flight",
      threadId: "t-stale-lock",
      harnessId: "pi",
      isOfficial: false,
      cwd: "/tmp",
      startedAtMs: Date.now() - 1_000,
      resumeAttemptCount: 0,
    });

    const lockPath = path.join(journalDir, `${id}.json.adopt-lock`);
    const staleToken = "0123456789abcdef0123456789abcdef";
    writeFileSync(
      lockPath,
      `${JSON.stringify({ owner: { pid: 999_904, boot }, token: staleToken })}\n`,
    );
    // Simulate another live Host currently holding the reclaim lock for this exact stale token.
    const reclaimPath = `${lockPath}.reclaim.${staleToken}`;
    writeFileSync(
      reclaimPath,
      `${JSON.stringify({ owner: { pid: process.pid, boot }, token: "fedcba9876543210" })}\n`,
    );

    const store = new FileRestartTaskJournalStore(journalDir, undefined, { pid: 999_905, boot });
    const blocked = await store.adopt();
    expect(blocked).toEqual([]);
    // The existing lock must NOT have been removed while another live Host holds reclaim!
    expect(existsSync(lockPath)).toBe(true);

    // Once the uncontested stale lock is free of active reclaim, adoption reclaims it cleanly.
    rmSync(reclaimPath, { force: true });
    const adopted = await store.adopt();
    expect(adopted.map((r) => r.threadId)).toEqual(["t-stale-lock"]);
    expect(existsSync(lockPath)).toBe(false);
  });
});
