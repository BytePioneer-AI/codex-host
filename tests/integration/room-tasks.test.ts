import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  roomTasksParamsSchema,
  roomTasksResultSchema,
  type GroupMember,
  type RoomTaskDraft,
  type RoomTasksParams,
  type RoomTasksResult,
} from "@codexhost/shared-contracts";
import { expect, it, onTestFinished } from "vitest";
import type {
  DelegationControlApi,
  DelegationThreadSnapshot,
  ThreadSendInput,
} from "../../packages/host-runtime/src/delegation-types.js";
import { RoomTaskService } from "../../packages/host-runtime/src/room-task-service.js";
import {
  groupMember,
  groupMessage,
  groupRoom,
} from "../../packages/host-runtime/test/group-chat-fixture.js";

function draft(owner: GroupMember, dependsOn: string[] = []): RoomTaskDraft {
  return {
    ownerId: owner.memberId,
    deliverable: `Prepare ${owner.handle} notes`,
    check: "Verify all examples",
    paths: [`docs/${owner.handle}.md`],
    dependsOn,
  };
}

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "room-tasks-"));
  onTestFinished(() => rm(directory, { recursive: true, force: true }));
  const writer = groupMember("writer");
  const editor = groupMember("editor");
  const reviewer = groupMember("reviewer");
  const room = groupRoom([writer, editor, reviewer], {
    lastSeq: 2,
    leaderMemberId: reviewer.memberId,
  });
  const { roomId } = room;
  const messages = [
    groupMessage(roomId, 1, "Prepare and review the examples"),
    groupMessage(roomId, 2, "Private instructions", {
      mentionedMemberIds: [writer.memberId],
      visibleToMemberIds: [writer.memberId],
    }),
  ];
  const sent: ThreadSendInput[] = [];
  const turns = new Map<string, NonNullable<DelegationThreadSnapshot["turn"]>>();
  const api: Pick<DelegationControlApi, "send" | "read"> = {
    async send(input) {
      sent.push(input);
      const turnId = randomUUID();
      turns.set(input.threadId, { turnId, status: "running" });
      return {
        hostId: input.hostId ?? "local",
        threadId: input.threadId,
        harnessId: "pi",
        turnId,
        status: "running",
        next: { read: "read", wait: "wait" },
      };
    },
    async read({ hostId = "local", threadId, watchTurnIds }) {
      const turn = turns.get(threadId) ?? null;
      const status = turn?.status ?? "completed";
      return {
        hostId,
        threadId,
        harnessId: "pi",
        status,
        turn,
        matchedTurns: turn && watchTurnIds?.includes(turn.turnId) ? [turn] : [],
        progress: [],
        result:
          status === "running"
            ? { availability: "pending" }
            : { availability: "available", text: "Private Thread output" },
      };
    },
  };
  function open() {
    return new RoomTaskService({
      directory,
      whileRostersFrozen: (work) => work(),
      room: async (id) => (id === roomId ? structuredClone(room) : null),
      publicSource: async (id, seq) =>
        messages.some((m) => m.roomId === id && m.seq === seq && !m.visibleToMemberIds),
      api,
    });
  }
  let service = open();
  async function list(): Promise<RoomTasksResult> {
    return roomTasksResultSchema.parse(await service.execute({ action: "list", roomId }));
  }
  let board = await list();
  expect(board).toMatchObject({ roomId, readOnly: false, tasks: [] });

  function target(taskId: string) {
    return { roomId, revision: board.revision, taskId };
  }
  function task(id: string) {
    return board.tasks.find((item) => item.id === id)!;
  }
  function execute(params: RoomTasksParams) {
    return service.execute(roomTasksParamsSchema.parse(params));
  }
  async function apply(params: RoomTasksParams) {
    board = roomTasksResultSchema.parse(await execute(params));
  }
  async function reject(params: RoomTasksParams) {
    await expect(execute(params)).rejects.toThrow();
  }
  async function create(owner: GroupMember, dependsOn: string[] = []) {
    const previous = board;
    const input = draft(owner, dependsOn);
    await apply({ action: "create", roomId, revision: board.revision, sourceSeq: 1, draft: input });
    expect(board.revision).toBeGreaterThan(previous.revision);
    const added = board.tasks.filter((item) => !previous.tasks.some((old) => old.id === item.id));
    expect(added).toMatchObject([
      { ...input, sourceSeq: 1, ownerThreadId: owner.threadId, attempts: [] },
    ]);
    return added[0]!.id;
  }
  async function reopen() {
    service = open();
    board = await list();
    return board;
  }
  return {
    room,
    writer,
    editor,
    reviewer,
    sent,
    turns,
    list,
    task,
    target,
    execute,
    apply,
    reject,
    create,
    reopen,
    start: (taskId: string) =>
      apply({ action: "start", ...target(taskId), requestId: randomUUID() }),
  };
}

it("rejects a whisper as a task source without publishing a task or advancing the revision", async () => {
  const { writer, list, reject, reopen, sent } = await fixture();
  const before = await list();
  await reject({
    action: "create",
    roomId: before.roomId,
    revision: before.revision,
    sourceSeq: 2,
    draft: draft(writer),
  });
  expect(await reopen()).toEqual(before);
  expect(sent).toEqual([]);
});

it("requires evidence and acceptance of both prerequisites before an explicit review start", async () => {
  const {
    writer,
    editor,
    reviewer,
    create,
    task,
    target,
    start,
    apply,
    reject,
    turns,
    sent,
    reopen,
  } = await fixture();
  const first = await create(writer);
  const second = await create(editor);
  const review = await create(reviewer, [first, second]);
  expect(task(first).status).toBe("ready");
  expect(task(second).status).toBe("ready");
  expect(task(review).status).toBe("waiting");
  await reject({ action: "start", ...target(review), requestId: randomUUID() });
  expect(sent).toEqual([]);

  const prerequisites = [
    [first, writer],
    [second, editor],
  ] as const;
  for (const [id, owner] of prerequisites) {
    await start(id);
    const turn = turns.get(owner.threadId)!;
    expect(task(id)).toMatchObject({
      status: "running",
      attempts: [
        {
          ownerId: owner.memberId,
          threadId: owner.threadId,
          hostId: "local",
          turnId: turn.turnId,
          status: "running",
        },
      ],
    });
    const evidence = `Verified ${owner.handle} examples`;
    await reject({ action: "accept", ...target(id), evidence });
    turn.status = "completed";
    await apply({ action: "refresh", ...target(id) });
    expect(task(id)).toMatchObject({ status: "review", attempts: [{ status: "completed" }] });
    expect(task(review).status).toBe("waiting");
    await reject({ action: "start", ...target(review), requestId: randomUUID() });
    const empty = { action: "accept", ...target(id), evidence: " " };
    expect(roomTasksParamsSchema.safeParse(empty).success).toBe(false);
    await apply({ action: "accept", ...target(id), evidence });
    expect(task(id)).toMatchObject({ status: "done", evidence });
    expect(task(review).status).toBe(id === first ? "waiting" : "ready");
  }

  expect(JSON.stringify(await reopen())).not.toContain("Private Thread output");
  expect(task(review).status).toBe("ready");
  expect(sent.map((input) => input.threadId)).toEqual([writer.threadId, editor.threadId]);
  await start(review);
  expect(sent.map((input) => input.threadId)).toEqual([
    writer.threadId,
    editor.threadId,
    reviewer.threadId,
  ]);
  expect(JSON.stringify(sent)).not.toContain("Private Thread output");
  expect(task(review).status).toBe("running");
});

it("keeps a failed prerequisite visible and blocks its dependent review", async () => {
  const { writer, reviewer, create, task, target, start, apply, reject, turns, sent } =
    await fixture();
  const first = await create(writer);
  const review = await create(reviewer, [first]);
  await start(first);
  turns.get(writer.threadId)!.status = "failed";
  await apply({ action: "refresh", ...target(first) });
  const failed = task(first);
  expect(failed).toMatchObject({ status: "failed", attempts: [{ status: "failed" }] });
  expect(failed.reason ?? failed.attempts[0]?.reason).toBeTruthy();
  expect(task(review).status).toBe("waiting");
  await reject({ action: "start", ...target(review), requestId: randomUUID() });
  expect(sent.map((input) => input.threadId)).toEqual([writer.threadId]);
});

it("rejects stale edits and indirect cycles without changing the saved plan", async () => {
  const { writer, editor, reviewer, create, target, reject, list, reopen, sent } = await fixture();
  const first = await create(writer);
  const stale = target(first);
  const second = await create(editor, [first]);
  const third = await create(reviewer, [second]);
  const saved = await list();
  await reject({ action: "edit", ...stale, draft: { ...draft(writer), check: "Stale check" } });
  await reject({ action: "edit", ...target(first), draft: draft(writer, [third]) });
  expect(await reopen()).toEqual(saved);
  expect(sent).toEqual([]);
});

it.each(["removed", "rebound"])(
  "requires deliberate reassignment after the owner's seat is %s",
  async (change) => {
    const { room, writer, editor, create, task, target, reject, apply, start, sent, reopen } =
      await fixture();
    const id = await create(writer);
    const seat = room.members.find((member) => member.memberId === writer.memberId)!;
    if (change === "removed") {
      seat.status = "removed";
      room.members.push(groupMember(writer.handle));
    } else {
      seat.formerThreadIds = [writer.threadId];
      seat.threadId = groupMember("replacement").threadId;
    }
    room.rosterVersion++;
    await reopen();
    await reject({ action: "start", ...target(id), requestId: randomUUID() });
    expect(sent).toEqual([]);
    await apply({ action: "edit", ...target(id), draft: draft(editor) });
    expect(task(id)).toMatchObject({ ownerId: editor.memberId, ownerThreadId: editor.threadId });
    expect(sent).toEqual([]);
    await start(id);
    expect(sent.map((input) => input.threadId)).toEqual([editor.threadId]);
  },
);

it("keeps a single dispatch receipt across a repeated start and a service restart", async () => {
  const { writer, create, target, execute, task, sent, reopen } = await fixture();
  const id = await create(writer);
  const start = { action: "start", ...target(id), requestId: randomUUID() } as const;
  const results = await Promise.allSettled([execute(start), execute(start)]);
  const accepted = results.filter((result) => result.status === "fulfilled");
  expect(accepted.length).toBeGreaterThan(0);
  for (const result of accepted) roomTasksResultSchema.parse(result.value);
  await reopen();
  const receipt = task(id).attempts;
  expect(receipt).toMatchObject([{ requestId: start.requestId, threadId: writer.threadId }]);
  // A replay may return the receipt or reject the stale revision.
  const replay = await execute(start).catch(() => null);
  if (replay) expect(roomTasksResultSchema.parse(replay).tasks[0]?.attempts).toEqual(receipt);
  await reopen();
  expect(task(id).attempts).toEqual(receipt);
  expect(sent.map((input) => input.threadId)).toEqual([writer.threadId]);
});
