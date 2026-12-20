import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type {
  GroupMember,
  GroupRoom,
  RoomTaskDraft,
  RoomTasksResult,
} from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  DelegationControlError,
  type DelegationThreadSnapshot,
  type DelegationThreadStatus,
  type ThreadReadInput,
  type ThreadSendInput,
  type ThreadSendResult,
} from "../src/delegation-types.js";
import { ROOM_TASKS_READ_ONLY_ENV, RoomTaskService } from "../src/room-task-service.js";

const ROOM = randomUUID();
const LEADER = randomUUID();
const ALICE = randomUUID();
const BOB = randomUUID();

function member(
  memberId: string,
  handle: string,
  threadId: string,
  patch: object = {},
): GroupMember {
  return {
    memberId,
    threadId,
    handle,
    displayName: handle,
    harnessId: "codex",
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 0,
    lastMemoryVersion: 0,
    createdAt: "2026-12-19T00:00:00.000Z",
    ...patch,
  } as unknown as GroupMember;
}

function makeRoom(): GroupRoom {
  return {
    roomId: ROOM,
    title: "Room",
    defaultCwd: "/repo",
    unmentionedPolicy: "none",
    leaderMemberId: LEADER,
    allowAgentMentions: true,
    maxAgentHops: 3,
    lastSeq: 10,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 0,
    relayPaused: false,
    pinned: false,
    createdAt: "2026-12-19T00:00:00.000Z",
    updatedAt: "2026-12-19T00:00:00.000Z",
    members: [
      member(LEADER, "lead", "thread-lead"),
      member(ALICE, "alice", "thread-alice"),
      member(BOB, "bob", "thread-bob"),
    ],
  } as unknown as GroupRoom;
}

function draft(ownerId: string, dependsOn: string[] = []): RoomTaskDraft {
  return { ownerId, deliverable: "Ship it", check: "Tests pass", paths: ["src/"], dependsOn };
}

function snapshot(
  threadId: string,
  patch: Partial<DelegationThreadSnapshot> = {},
): DelegationThreadSnapshot {
  return {
    threadId,
    harnessId: "codex",
    status: "completed",
    turn: null,
    progress: [],
    result: { availability: "pending" },
    ...patch,
  } as DelegationThreadSnapshot;
}

let directory: string;
let room: GroupRoom;
let sends: ThreadSendInput[];
let send: (input: ThreadSendInput) => Promise<ThreadSendResult>;
let read: (input: ThreadReadInput) => Promise<DelegationThreadSnapshot>;
let service: RoomTaskService;
let rosterFrozen = false;
let makeService: (loadRoom?: () => Promise<GroupRoom>) => RoomTaskService;

const storeFile = () => path.join(directory, `${ROOM}.json`);

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "room-tasks-"));
  room = makeRoom();
  sends = [];
  send = async (input) =>
    ({
      threadId: input.threadId,
      turnId: `turn-${sends.length}`,
      harnessId: "codex",
      status: "running",
    }) as ThreadSendResult;
  read = async (input) => snapshot(input.threadId);
  makeService = (loadRoom = async () => room) =>
    new RoomTaskService({
      directory,
      whileRostersFrozen: async (work) => {
        rosterFrozen = true;
        try {
          return await work();
        } finally {
          rosterFrozen = false;
        }
      },
      room: async (roomId) => (roomId === ROOM ? loadRoom() : null),
      publicSource: async (_roomId, seq) => seq !== 7,
      api: {
        send: (input) => {
          sends.push(input);
          return send(input);
        },
        read: (input) => read(input),
      },
    });
  service = makeService();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(directory, { recursive: true, force: true });
});

async function create(
  revision: number,
  value: RoomTaskDraft,
  sourceSeq = 3,
): Promise<RoomTasksResult> {
  return service.execute({ roomId: ROOM, action: "create", revision, sourceSeq, draft: value });
}

const start = (taskId: string, revision: number, requestId: string = randomUUID()) =>
  service.execute({ roomId: ROOM, action: "start", revision, taskId, requestId });
const refresh = (taskId: string) =>
  service.execute({ roomId: ROOM, action: "refresh", revision: 0, taskId });
const stop = (taskId: string, revision: number) =>
  service.execute({ roomId: ROOM, action: "stop", revision, taskId });
const editTask = (taskId: string, revision: number, value: RoomTaskDraft) =>
  service.execute({ roomId: ROOM, action: "edit", revision, taskId, draft: value });
const accept = (taskId: string, revision: number) =>
  service.execute({ roomId: ROOM, action: "accept", revision, taskId, evidence: "Checked" });
const list = () => service.execute({ roomId: ROOM, action: "list" });

/** Owner Thread reads that report each watched Turn's status from `turns`. */
function threadState(
  turns: Record<string, DelegationThreadStatus>,
  patch: Partial<DelegationThreadSnapshot> = {},
): void {
  read = async (input) =>
    snapshot(input.threadId, {
      matchedTurns: (input.watchTurnIds ?? [])
        .filter((turnId) => turns[turnId] !== undefined)
        .map((turnId) => ({ turnId, status: turns[turnId]! })),
      ...patch,
    });
}

const code = (promise: Promise<unknown>) =>
  promise.then(
    () => "resolved",
    (error: unknown) => (error instanceof DelegationControlError ? error.code : String(error)),
  );

describe("RoomTaskService", () => {
  it("plans two children feeding a review and rejects cycles, self, unknown and stale edits", async () => {
    const a = (await create(0, draft(ALICE))).tasks[0]!;
    const b = (await create(1, draft(BOB))).tasks[1]!;
    const plan = await create(2, { ...draft(LEADER, [a.id, b.id]), deliverable: "Review" });
    const review = plan.tasks[2]!;

    // The owner is the explicit seat, distinct from the leader role.
    expect(a.ownerThreadId).toBe("thread-alice");
    expect(review.ownerThreadId).toBe("thread-lead");
    expect(plan.tasks.map((task) => task.status)).toEqual(["ready", "ready", "waiting"]);

    const edit = (taskId: string, dependsOn: string[], revision = 3) =>
      code(
        service.execute({
          roomId: ROOM,
          action: "edit",
          revision,
          taskId,
          draft: draft(ALICE, dependsOn),
        }),
      );
    expect(await edit(a.id, [review.id])).toBe("INVALID_ARGUMENT");
    expect(await edit(a.id, [a.id])).toBe("INVALID_ARGUMENT");
    expect(await edit(a.id, [randomUUID()])).toBe("INVALID_ARGUMENT");
    expect(await edit(a.id, [], 2)).toBe("CONFLICT");
    expect(await code(create(3, draft(ALICE), 7))).toBe("INVALID_ARGUMENT");
    expect(await code(create(3, draft(ALICE), 11))).toBe("INVALID_ARGUMENT");

    const listed = await service.execute({ roomId: ROOM, action: "list" });
    expect(listed.revision).toBe(3);
    expect(JSON.parse(await readFile(storeFile(), "utf8"))).toMatchObject({
      formatVersion: 1,
      revision: 3,
    });
  });

  it("starts once, reconciles only the exact Turn and requires acceptance evidence", async () => {
    const a = (await create(0, draft(ALICE))).tasks[0]!;
    await create(1, draft(BOB, [a.id]));
    let persistedBeforeSend: unknown;
    send = async (input) => {
      persistedBeforeSend = JSON.parse(await readFile(storeFile(), "utf8")).tasks[0].attempts[0]
        .status;
      return {
        threadId: input.threadId,
        turnId: "turn-a",
        harnessId: "codex",
        status: "running",
      } as ThreadSendResult;
    };
    const requestId = randomUUID();
    const started = await service.execute({
      roomId: ROOM,
      action: "start",
      revision: 2,
      taskId: a.id,
      requestId,
    });
    expect(persistedBeforeSend).toBe("sending");
    expect(started.tasks[0]).toMatchObject({
      status: "running",
      attempts: [{ status: "running", turnId: "turn-a" }],
    });
    expect(sends).toEqual([expect.objectContaining({ threadId: "thread-alice" })]);
    expect(sends[0]).not.toHaveProperty("steer");

    // A duplicate request dispatches nothing.
    await service.execute({ roomId: ROOM, action: "start", revision: 2, taskId: a.id, requestId });
    expect(sends).toHaveLength(1);

    // A later, unrelated Turn on the owner Thread is not taken as this task's completion.
    read = async (input) =>
      snapshot(input.threadId, {
        status: "completed",
        turn: { turnId: "turn-other", status: "completed" },
        matchedTurns: [{ turnId: "turn-a", status: "running" }],
      });
    const refresh = () =>
      service.execute({ roomId: ROOM, action: "refresh", revision: 0, taskId: a.id });
    expect((await refresh()).tasks[0]!.status).toBe("running");

    read = async (input) =>
      snapshot(input.threadId, { matchedTurns: [{ turnId: "turn-a", status: "completed" }] });
    const reviewed = await refresh();
    expect(reviewed.tasks[0]!.status).toBe("review");
    expect(reviewed.tasks[1]!.status).toBe("waiting");

    const accepted = await service.execute({
      roomId: ROOM,
      action: "accept",
      revision: reviewed.revision,
      taskId: a.id,
      evidence: "CI green",
    });
    expect(accepted.tasks[0]).toMatchObject({ status: "done", evidence: "CI green" });
    expect(accepted.tasks[1]!.status).toBe("ready");
  });

  it("refuses busy, removed, remote, shared and replaced owner seats", async () => {
    const a = (await create(0, draft(ALICE))).tasks[0]!;
    read = async (input) => snapshot(input.threadId, { status: "running" });
    expect(
      await code(
        service.execute({
          roomId: ROOM,
          action: "start",
          revision: 1,
          taskId: a.id,
          requestId: randomUUID(),
        }),
      ),
    ).toBe("THREAD_BUSY");
    expect(sends).toHaveLength(0);

    room.members[1] = member(ALICE, "alice", "thread-alice-2");
    read = async (input) => snapshot(input.threadId);
    expect(
      await code(
        service.execute({
          roomId: ROOM,
          action: "start",
          revision: 1,
          taskId: a.id,
          requestId: randomUUID(),
        }),
      ),
    ).toBe("CONFLICT");
    // Reassignment is an explicit edit that captures the current seat Thread.
    const edited = await service.execute({
      roomId: ROOM,
      action: "edit",
      revision: 1,
      taskId: a.id,
      draft: draft(ALICE),
    });
    expect(edited.tasks[0]!.ownerThreadId).toBe("thread-alice-2");

    room.members[2] = member(BOB, "bob", "thread-bob", { status: "removed" });
    expect(await code(create(2, draft(BOB)))).toBe("INVALID_ARGUMENT");
    room.members[2] = member(BOB, "bob", "thread-bob", {
      hostId: "remote-peer:abc",
    });
    expect(await code(create(2, draft(BOB)))).toBe("UNSUPPORTED");
    room.members[2] = member(BOB, "bob", "thread-alice-2");
    expect(await code(create(2, draft(BOB)))).toBe("CONFLICT");
  });

  it("keeps the roster frozen from the final owner read through asynchronous dispatch", async () => {
    const task = (await create(0, draft(ALICE))).tasks[0]!;
    const observed: boolean[] = [];
    service = makeService(async () => {
      observed.push(rosterFrozen);
      return room;
    });
    const respond = send;
    send = async (input) => {
      await Promise.resolve();
      observed.push(rosterFrozen);
      return respond(input);
    };
    await start(task.id, 1);
    expect(observed.slice(-2)).toEqual([true, true]);
    expect(rosterFrozen).toBe(false);
    expect(sends).toHaveLength(1);
  });

  it("checks the current owner after persisting the attempt and before sending", async () => {
    const task = (await create(0, draft(ALICE))).tasks[0]!;
    service = makeService(async () => {
      const current = makeRoom();
      const stored = JSON.parse(await readFile(storeFile(), "utf8"));
      if (stored.tasks[0].attempts.at(-1)?.status === "sending") {
        current.members[1] = member(ALICE, "alice", "replacement");
      }
      return current;
    });
    await start(task.id, 1);
    expect(sends).toEqual([]);
    expect((await list()).tasks[0]).toMatchObject({
      status: "failed",
      attempts: [{ status: "failed", threadId: "thread-alice" }],
    });
  });

  it("allows explicit retry only when a transport error proves the Turn never started", async () => {
    const task = (await create(0, draft(ALICE))).tasks[0]!;
    send = async () => {
      throw new DelegationControlError("RUNTIME_UNREACHABLE", "private", {
        notStarted: sends.length === 1,
      });
    };
    const first = await start(task.id, 1);
    expect(first.tasks[0]).toMatchObject({ status: "failed", attempts: [{ status: "failed" }] });
    const second = await start(task.id, first.revision);
    expect(second.tasks[0]!.status).toBe("unknown");
    expect(await code(start(task.id, second.revision))).toBe("CONFLICT");
    expect(await readFile(storeFile(), "utf8")).not.toContain("private");
  });

  it("records an unknown dispatch without resending and stopping never makes it retryable", async () => {
    const a = (await create(0, draft(ALICE))).tasks[0]!;
    send = async () => {
      throw new Error("socket closed at C:/Users/private/secret");
    };
    const started = await start(a.id, 1);
    expect(started.tasks[0]).toMatchObject({
      status: "unknown",
      attempts: [{ status: "unknown" }],
    });
    expect(await code(start(a.id, started.revision))).toBe("CONFLICT");
    const refreshed = await refresh(a.id);
    expect(refreshed.tasks[0]!.status).toBe("unknown");
    const stopped = await service.execute({
      roomId: ROOM,
      action: "stop",
      revision: refreshed.revision,
      taskId: a.id,
    });
    expect(stopped.tasks[0]).toMatchObject({
      status: "stopped",
      attempts: [{ status: "unknown" }],
    });
    // Neither a stop nor an edit turns the unverified attempt into a runnable task.
    expect(await code(start(a.id, stopped.revision))).toBe("CONFLICT");
    expect(await code(editTask(a.id, stopped.revision, draft(BOB)))).toBe("CONFLICT");
    expect(sends).toHaveLength(1);
    expect(await readFile(storeFile(), "utf8")).not.toContain("secret");
  });

  it("honours a data-directory rollback marker without relying on the launcher environment", async () => {
    const task = (await create(0, draft(ALICE))).tasks[0]!;
    const marker = path.join(directory, "READ_ONLY");
    const before = await readFile(storeFile(), "utf8");
    await writeFile(marker, "");
    expect(await list()).toMatchObject({ readOnly: true, revision: 1 });
    expect(await code(start(task.id, 1))).toBe("FORBIDDEN");
    expect(await readFile(storeFile(), "utf8")).toBe(before);
    await rm(marker);
    expect(await list()).toMatchObject({ readOnly: false, revision: 1 });
  });

  it("holds claim changes, across Host instances, while a cross-room claim check runs", async () => {
    let release!: () => void;
    // Another Host instance in this process opens the same data directory.
    const held = makeService().withClaimsLocked(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    let created = false;
    const creating = create(0, draft(ALICE)).then(() => (created = true));
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(created).toBe(false);
    expect((await list()).tasks).toHaveLength(0);
    release();
    await held;
    await creating;
    expect((await list()).tasks).toHaveLength(1);
  });

  it("only lists a newer store when the room and complete board are readable", async () => {
    const board = await create(0, draft(ALICE));
    const newer = { ...board, formatVersion: 99 };
    await writeFile(storeFile(), JSON.stringify(newer));
    expect(await list()).toEqual({ ...board, readOnly: true });
    expect(await code(create(1, draft(BOB)))).toBe("FORBIDDEN");
    for (const patch of [
      { tasks: [{ status: "future" }] },
      { roomId: randomUUID() },
      { revision: -1 },
    ]) {
      const before = JSON.stringify({ ...newer, ...patch });
      await writeFile(storeFile(), before);
      await expect(list()).rejects.toThrow();
      await expect(create(1, draft(BOB))).rejects.toThrow();
      expect(await readFile(storeFile(), "utf8")).toBe(before);
    }
  });

  it("archives one settled leaf at capacity, retaining evidence and all live prerequisites", async () => {
    const task = (await create(0, draft(ALICE))).tasks[0]!;
    await start(task.id, 1);
    threadState({ "turn-1": "completed" });
    const done = (await accept(task.id, (await refresh(task.id)).revision)).tasks[0]!;
    const prerequisite = { ...task, id: randomUUID(), status: "stopped" };
    const incoming = { ...task, id: randomUUID(), status: "stopped" };
    const frozen = { ...task, id: randomUUID(), status: "done", evidence: "Verified" };
    const blocked = {
      ...task,
      id: randomUUID(),
      ownerId: BOB,
      ownerThreadId: "thread-bob",
      status: "waiting",
      dependsOn: [prerequisite.id],
    };
    const unresolved = Array.from({ length: 59 }, () => ({
      ...task,
      id: randomUUID(),
      status: "stopped",
      attempts: [
        {
          requestId: randomUUID(),
          ownerId: ALICE,
          threadId: task.ownerThreadId,
          hostId: "local",
          startedAt: 1,
          status: "unknown",
          step: draft(ALICE, [frozen.id]),
        },
      ],
    }));
    const retained = [prerequisite, incoming, frozen, blocked, ...unresolved];
    const file = { formatVersion: 1, roomId: ROOM, revision: 100, tasks: [...retained, done] };
    await writeFile(storeFile(), JSON.stringify(file));
    const before = await readFile(storeFile(), "utf8");
    await expect(create(100, draft(LEADER, [incoming.id, done.id]))).rejects.toThrow();
    expect(await readFile(storeFile(), "utf8")).toBe(before);

    const board = await create(100, draft(LEADER, [incoming.id]));
    expect(board.tasks.slice(0, -1)).toEqual(retained);
    expect(board.tasks.at(-1)).toMatchObject({ status: "waiting", dependsOn: [incoming.id] });
    service = makeService();
    expect(await list()).toEqual(board);
    expect(await start(done.id, 1, done.attempts[0]!.requestId)).toEqual(board);
    const stopped = await stop(board.tasks.at(-1)!.id, board.revision);
    const stored = JSON.parse(await readFile(storeFile(), "utf8"));
    expect(stored.archivedTasks).toEqual([done]);

    // A full archive must not rotate out old evidence to make space.
    const full = JSON.stringify({
      ...stored,
      archivedTasks: [
        done,
        ...Array.from({ length: 255 }, () => ({ ...incoming, id: randomUUID() })),
      ],
    });
    await writeFile(storeFile(), full);
    expect(await code(create(stopped.revision, draft(LEADER)))).toBe("CONFLICT");
    expect(await readFile(storeFile(), "utf8")).toBe(full);
  });

  it("serializes concurrent writers and honours read-only rollback and corrupt stores", async () => {
    const results = await Promise.all([code(create(0, draft(ALICE))), code(create(0, draft(BOB)))]);
    expect(results.sort()).toEqual(["CONFLICT", "resolved"]);

    const before = await readFile(storeFile(), "utf8");
    vi.stubEnv(ROOM_TASKS_READ_ONLY_ENV, "1");
    const listed = await service.execute({ roomId: ROOM, action: "list" });
    expect(listed).toMatchObject({ readOnly: true, revision: 1 });
    expect(await code(create(1, draft(ALICE)))).toBe("FORBIDDEN");
    expect(await readFile(storeFile(), "utf8")).toBe(before);
    vi.unstubAllEnvs();

    await writeFile(storeFile(), "{not json");
    expect(await code(service.execute({ roomId: ROOM, action: "list" }))).not.toBe("resolved");
    expect(await readFile(storeFile(), "utf8")).toBe("{not json");
  });
});

describe("RoomTaskService interruption review", () => {
  it("freezes each step and receipt, reconfirms a failure and links one retry per explicit start", async () => {
    const lead = (await create(0, draft(LEADER))).tasks[0]!;
    const a = (await create(1, draft(ALICE))).tasks[1]!;
    const b = (await create(2, draft(BOB))).tasks[2]!;
    read = async (input) => snapshot(input.threadId, { cwd: "/repo" });
    let state = await start(lead.id, 3);
    state = await start(a.id, state.revision);
    const confirmed = state.revision;
    state = await start(b.id, confirmed);
    expect(sends.map((input) => input.threadId)).toEqual([
      "thread-lead",
      "thread-alice",
      "thread-bob",
    ]);
    const first = state.tasks[2]!.attempts[0]!;
    expect(first).toMatchObject({
      revision: confirmed,
      cwd: "/repo",
      hostId: "local",
      threadId: "thread-bob",
      turnId: "turn-3",
      step: draft(BOB),
    });

    // Two siblings finish, the third child is interrupted.
    threadState(
      { "turn-1": "completed", "turn-2": "completed", "turn-3": "interrupted" },
      { cwd: "/repo" },
    );
    await refresh(lead.id);
    await refresh(a.id);
    state = await refresh(b.id);
    expect(state.tasks.map((task) => task.status)).toEqual(["review", "review", "failed"]);
    expect(state.tasks[0]!.attempts[0]).toMatchObject({
      status: "completed",
      evidence: "Turn turn-1 completed",
    });
    expect(state.tasks[2]).toMatchObject({ reason: "Turn was interrupted" });
    // A duplicate notification changes nothing and starts nothing.
    expect((await refresh(b.id)).revision).toBe(state.revision);

    // The failure is confirmed again on its exact Turn before a retry is sent.
    threadState({ "turn-3": "running" }, { cwd: "/repo" });
    expect(await code(start(b.id, state.revision))).toBe("CONFLICT");
    expect(sends).toHaveLength(3);
    expect((await list()).tasks[2]!.status).toBe("running");

    threadState({ "turn-3": "failed" }, { cwd: "/repo" });
    state = await refresh(b.id);
    const retryId = randomUUID();
    state = await start(b.id, state.revision, retryId);
    await start(b.id, state.revision, retryId);
    expect(sends).toHaveLength(4);
    expect(
      state.tasks[2]!.attempts.map((attempt) => [attempt.status, attempt.previousRequestId]),
    ).toEqual([
      ["failed", undefined],
      ["running", first.requestId],
    ]);
  });

  it("accepts verified work after a lost receipt without claiming a Turn or resending", async () => {
    const task = (await create(0, draft(ALICE))).tasks[0]!;
    await create(1, draft(BOB, [task.id]));
    let crashed = "";
    send = async () => {
      crashed = await readFile(storeFile(), "utf8");
      throw new Error("Host stopped");
    };
    const requestId = randomUUID();
    await start(task.id, 2, requestId);
    await writeFile(storeFile(), crashed);
    service = makeService();
    const board = await list();
    const verify = {
      roomId: ROOM,
      action: "accept" as const,
      taskId: task.id,
      revision: board.revision,
      verifiedRequestId: requestId,
      evidence: "Inspected the deliverable and ran the checks",
    };
    expect(board.tasks[1]!.status).toBe("waiting");
    expect(await code(accept(task.id, board.revision))).toBe("CONFLICT");
    expect(await code(service.execute({ ...verify, verifiedRequestId: randomUUID() }))).toBe(
      "CONFLICT",
    );
    await expect(service.execute({ ...verify, evidence: " " })).rejects.toThrow();
    service = makeService(async () =>
      rosterFrozen
        ? {
            ...room,
            members: room.members.map((m) =>
              m.memberId === ALICE ? member(ALICE, "Alice", "rebound") : m,
            ),
          }
        : room,
    );
    expect(await code(service.execute(verify))).toBe("CONFLICT");
    service = makeService();
    const stopped = await stop(task.id, board.revision);
    expect(await code(service.execute(verify))).toBe("CONFLICT");
    await service.execute({ ...verify, revision: stopped.revision });
    service = makeService();
    const saved = await list();
    expect(saved.tasks[0]).toMatchObject({
      status: "done",
      evidence: verify.evidence,
      attempts: [{ requestId, status: "unknown" }],
    });
    expect(saved.tasks[0]!.attempts[0]!.turnId).toBeUndefined();
    expect(saved.tasks[1]!.status).toBe("ready");
    expect(sends).toHaveLength(1);
  });

  it("recovers a shutdown before the receipt as unknown and continues after it without resending", async () => {
    const a = (await create(0, draft(ALICE))).tasks[0]!;
    let crashed = "";
    send = async () => {
      crashed = await readFile(storeFile(), "utf8");
      throw new Error("host killed");
    };
    await start(a.id, 1);
    await writeFile(storeFile(), crashed); // the store as the stopped Host left it
    service = makeService();
    const listed = await list();
    expect(listed.tasks[0]).toMatchObject({
      status: "unknown",
      attempts: [
        { status: "unknown", reason: "The Host stopped before the dispatch receipt was saved" },
      ],
    });
    expect(await readFile(storeFile(), "utf8")).toBe(crashed);
    expect(await code(start(a.id, listed.revision))).toBe("CONFLICT");
    expect((await refresh(a.id)).tasks[0]!.status).toBe("unknown");
    expect(sends).toHaveLength(1);

    // Stopping and creating a new task for the seat is the deliberate way forward.
    const stopped = await stop(a.id, (await list()).revision);
    send = async (input) =>
      ({
        threadId: input.threadId,
        turnId: "turn-b",
        harnessId: "codex",
        status: "running",
      }) as ThreadSendResult;
    const created = await create(stopped.revision, draft(ALICE));
    const b = created.tasks[1]!;
    const requestId = randomUUID();
    const started = await start(b.id, created.revision, requestId);
    service = makeService(); // restart after the receipt was saved
    await start(b.id, started.revision, requestId);
    expect(sends).toHaveLength(2);
    read = async (input) =>
      snapshot(input.threadId, { matchedTurns: [{ turnId: "turn-b", status: "completed" }] });
    const reviewed = await refresh(b.id);
    expect(reviewed.tasks[1]).toMatchObject({
      status: "review",
      attempts: [{ turnId: "turn-b", status: "completed" }],
    });
    // Completed work is never dispatched again, even after stopping the task.
    const ended = await stop(b.id, reviewed.revision);
    expect(await code(start(b.id, ended.revision))).toBe("CONFLICT");
    expect(sends).toHaveLength(2);
  });

  it("releases an owner Thread once a stopped task's Turn finishes and keeps one unfinished task per seat", async () => {
    const a = (await create(0, draft(ALICE))).tasks[0]!;
    expect(await code(create(1, draft(ALICE)))).toBe("CONFLICT");
    const review = (await create(1, { ...draft(BOB, [a.id]), deliverable: "Review" })).tasks[1]!;
    expect(await code(editTask(review.id, 2, draft(ALICE, [a.id])))).toBe("CONFLICT");
    let state = await start(a.id, 2);
    state = await stop(a.id, state.revision);
    // A cancelled prerequisite keeps its dependent waiting.
    expect(state.tasks.map((task) => task.status)).toEqual(["stopped", "waiting"]);
    expect(await code(start(review.id, state.revision))).toBe("CONFLICT");

    const next = (await create(state.revision, draft(ALICE))).tasks[2]!;
    state = await list();
    threadState({ "turn-1": "running" });
    expect(await code(start(next.id, state.revision))).toBe("THREAD_BUSY");
    threadState({ "turn-1": "completed" });
    state = await start(next.id, state.revision);
    expect(state.tasks[0]).toMatchObject({
      status: "stopped",
      attempts: [{ status: "completed" }],
    });
    expect(state.tasks[2]).toMatchObject({ status: "running", attempts: [{ turnId: "turn-2" }] });
    // The stopped task cannot reopen while its seat owns another unfinished task.
    expect(await code(start(a.id, state.revision))).toBe("CONFLICT");
    expect(sends).toHaveLength(2);
  });

  it("treats a reused name as a different seat, starts reassigned work unlinked and stores no raw errors", async () => {
    const a = (await create(0, draft(ALICE))).tasks[0]!;
    send = async () => {
      throw new DelegationControlError("THREAD_BUSY", "busy in C:/Users/private");
    };
    let state = await start(a.id, 1);
    expect(state.tasks[0]).toMatchObject({
      status: "failed",
      reason: "The owner Thread refused the task (THREAD_BUSY)",
    });

    const replacement = randomUUID();
    room.members[1] = member(ALICE, "alice", "thread-alice", { status: "removed" });
    room.members.push(member(replacement, "alice", "thread-alice-new"));
    expect(await code(start(a.id, state.revision))).toBe("INVALID_ARGUMENT");
    const beforeReassignment = state.revision;
    state = await editTask(a.id, state.revision, draft(replacement));
    send = async (input) =>
      ({
        threadId: input.threadId,
        turnId: "turn-new",
        harnessId: "codex",
        status: "running",
      }) as ThreadSendResult;
    // A start issued before the reassignment never reaches the new owner.
    expect(await code(start(a.id, beforeReassignment))).toBe("CONFLICT");
    state = await start(a.id, state.revision);
    const retry = state.tasks[0]!.attempts[1]!;
    expect(retry).toMatchObject({
      ownerId: replacement,
      threadId: "thread-alice-new",
      step: draft(replacement),
    });
    expect(retry).not.toHaveProperty("previousRequestId");
    expect(sends.map((input) => input.threadId)).toEqual(["thread-alice", "thread-alice-new"]);
    expect(await readFile(storeFile(), "utf8")).not.toContain("private");
  });

  it("does not track the previous owner's failed Turn after reassignment", async () => {
    const a = (await create(0, draft(ALICE))).tasks[0]!;
    let state = await start(a.id, 1);
    threadState({ "turn-1": "failed" });
    state = await refresh(a.id);
    expect(state.tasks[0]!.status).toBe("failed");

    const replacement = randomUUID();
    room.members[1] = member(ALICE, "alice", "thread-alice", { status: "removed" });
    room.members.push(member(replacement, "alice-2", "thread-alice-new"));
    state = await editTask(a.id, state.revision, draft(replacement));
    read = async (input) => {
      if (input.threadId === "thread-alice")
        throw new DelegationControlError("THREAD_NOT_FOUND", "gone");
      return snapshot(input.threadId);
    };
    expect(await code(refresh(a.id))).toBe("CONFLICT");
    state = await start(a.id, (await list()).revision);
    expect(state.tasks[0]).toMatchObject({ status: "running", ownerThreadId: "thread-alice-new" });
    expect(state.tasks[0]!.attempts.map((attempt) => attempt.status)).toEqual([
      "failed",
      "running",
    ]);
    expect(sends.map((input) => input.threadId)).toEqual(["thread-alice", "thread-alice-new"]);
  });

  it("keeps an unreadable or relocated Turn on Refresh only until the exact Turn is confirmed", async () => {
    const a = (await create(0, draft(ALICE))).tasks[0]!;
    read = async (input) => snapshot(input.threadId, { cwd: "/repo/a" });
    let state = await start(a.id, 1);
    expect(state.tasks[0]!.attempts[0]).toMatchObject({ cwd: "/repo/a", turnId: "turn-1" });

    read = async () => {
      throw new DelegationControlError("RUNTIME_UNREACHABLE", "offline at 10.0.0.5");
    };
    state = await refresh(a.id);
    expect(state.tasks[0]).toMatchObject({
      status: "unknown",
      attempts: [
        {
          status: "unknown",
          turnId: "turn-1",
          reason: "The owner Turn could not be read (RUNTIME_UNREACHABLE)",
        },
      ],
    });
    expect(await code(start(a.id, state.revision))).toBe("CONFLICT");

    // Unreachable is not a lost receipt. This exact Turn must still be refreshed.
    expect(
      await code(
        service.execute({
          action: "accept",
          roomId: ROOM,
          taskId: a.id,
          revision: state.revision,
          evidence: "Checked",
          verifiedRequestId: state.tasks[0]!.attempts[0]!.requestId,
        }),
      ),
    ).toBe("CONFLICT");

    threadState({ "turn-1": "completed" });
    expect((await refresh(a.id)).tasks[0]!.status).toBe("unknown");

    // Reachable again, but the Thread now reports another folder: still unconfirmed.
    threadState({ "turn-1": "completed" }, { cwd: "/repo/b" });
    expect((await refresh(a.id)).tasks[0]).toMatchObject({
      status: "unknown",
      reason: "The owner Thread now uses a different folder than the dispatched step",
    });

    threadState({ "turn-1": "completed" }, { cwd: "/repo/a" });
    state = await refresh(a.id);
    expect(state.tasks[0]).toMatchObject({
      status: "review",
      attempts: [{ status: "completed", evidence: "Turn turn-1 completed" }],
    });
    expect((await accept(a.id, state.revision)).tasks[0]!.status).toBe("done");
    expect(sends).toHaveLength(1);
    expect(await readFile(storeFile(), "utf8")).not.toContain("10.0.0.5");
  });
});
