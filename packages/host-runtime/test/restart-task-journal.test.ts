import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import {
  GROUPS_CREATE_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_STOP_METHOD,
  GROUP_NO_REPLY_MARKER,
  formatGroupMemberMentionLink,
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
  standaloneFlightRecordId,
  standaloneQueuedRecordId,
  type RestartTaskJournalStore,
  type RestartTaskRecord,
} from "../src/restart-task-journal.js";
import {
  closeFixture,
  createFixture,
  messageParams,
  requestId,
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
      allocateDefaultCwd: async () => "/synthetic",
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
      readdirSync(journalDir).includes(`${standaloneFlightRecordId(threadId)}.json`),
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
      readdirSync(journalDir).includes(`${standaloneFlightRecordId(interruptedThreadId)}.json`),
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
      await stopFixture(fixture);
      await scope.close();
    });

    await startEntered.promise;
    await waitUntil(() => delegationApi?.isRestartResuming?.(officialThreadId) === true);
    allowStartFail.resolve();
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
    const read = vi.fn(async () => ({
      threadId: "child",
      harnessId: "pi" as const,
      status: "completed" as const,
      turn: { turnId: "turn-1", status: "completed" as const },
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
    await beforeWatch.watch({ threadId: "child", notifyThreadId: "parent", timeoutMs: 60_000 });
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
