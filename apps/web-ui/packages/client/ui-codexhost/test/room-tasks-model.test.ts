import { describe, expect, it } from "vitest";
import { hostThreadIdSchema } from "@codexhost/shared-contracts";
import type { RoomTask, RoomTasksResult } from "@codexhost/shared-contracts";
import {
  canCreateRoomTask,
  classifyRoomTasksFailure,
  createRoomTasksMutationGate,
  dependencyWouldCycle,
  deriveRoomTasksView,
  isPublicRoomMessage,
  isRoomTasksSupportedRoomId,
  parseRoomTaskPaths,
  roomTaskActions,
  roomTaskSourceRevealTarget,
  validateRoomTaskDraft,
} from "../src/client/groups/room-tasks-model.ts";

const roomId = "11111111-1111-4111-8111-111111111111";
const ownerA = "22222222-2222-4222-8222-222222222222";
const ownerB = "33333333-3333-4333-8333-333333333333";
const ownerC = "44444444-4444-4444-8444-444444444444";
const taskA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const taskB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const taskC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

function member(memberId: string, displayName: string, status: "active" | "removed" = "active") {
  return {
    memberId,
    displayName,
    threadId: `thread-${memberId.slice(0, 8)}`,
    status,
  };
}

function task(partial: Partial<RoomTask> & Pick<RoomTask, "id" | "ownerId" | "status">): RoomTask {
  return {
    deliverable: "Ship the patch",
    check: "Tests pass",
    paths: [],
    dependsOn: [],
    sourceSeq: 3,
    ownerThreadId: hostThreadIdSchema.parse(`thread-${partial.ownerId.slice(0, 8)}`),
    attempts: [],
    ...partial,
  };
}

const members = [member(ownerA, "Ada"), member(ownerB, "Bea"), member(ownerC, "Cara")];

describe("room tasks source and host gating", () => {
  it("creates only from public user or agent messages", () => {
    expect(isPublicRoomMessage({ senderType: "user" })).toBe(true);
    expect(isPublicRoomMessage({ senderType: "agent", visibleToMemberIds: [] })).toBe(false);
    expect(isPublicRoomMessage({ senderType: "system" })).toBe(false);
    expect(isPublicRoomMessage({ senderType: "user", visibleToMemberIds: [ownerA] })).toBe(false);
    expect(
      canCreateRoomTask({
        availability: "ready",
        readOnly: false,
        message: { senderType: "agent" },
      }),
    ).toBe(true);
    expect(
      canCreateRoomTask({
        availability: "unavailable",
        readOnly: false,
        message: { senderType: "user" },
      }),
    ).toBe(false);
    expect(
      canCreateRoomTask({
        availability: "ready",
        readOnly: true,
        message: { senderType: "user" },
      }),
    ).toBe(false);
  });

  it("treats remote room ids and method-not-found as unavailable", () => {
    expect(isRoomTasksSupportedRoomId(roomId)).toBe(true);
    expect(isRoomTasksSupportedRoomId("remote:peerhost01")).toBe(false);
    expect(classifyRoomTasksFailure({ code: -32601, message: "Not found" })).toBe("unsupported");
    expect(classifyRoomTasksFailure(new Error("HTTP 500"))).toBe("failed");
    expect(classifyRoomTasksFailure(new Error("HTTP 404"))).toBe("unsupported");
  });

  it("keeps Tasks available when a request names a missing task or room", () => {
    expect(classifyRoomTasksFailure({ code: -32602, message: "Task not found" })).toBe("failed");
    expect(classifyRoomTasksFailure({ code: -32602, message: "Room not found" })).toBe("failed");
    expect(
      classifyRoomTasksFailure({ code: -32000, message: "Room changed. Refresh the task list." }),
    ).toBe("failed");
    expect(classifyRoomTasksFailure(new Error("Task not found"))).toBe("failed");
  });

  it("tells a filtered source message apart from one that is not loaded", () => {
    const fromUser = { senderType: "user" } as Parameters<typeof roomTaskSourceRevealTarget>[0];
    expect(roomTaskSourceRevealTarget(undefined, new Set())).toBe("unloaded");
    expect(roomTaskSourceRevealTarget(undefined, new Set([ownerA]))).toBe("unloaded");
    expect(roomTaskSourceRevealTarget(fromUser, new Set())).toBe("loaded");
    expect(roomTaskSourceRevealTarget(fromUser, new Set([ownerA]))).toBe("filtered");
  });
});

describe("room tasks stale request protection", () => {
  it("does not let a reply from an earlier visit release the current mutation", () => {
    const gate = createRoomTasksMutationGate();
    const first = gate.begin()!;
    expect(gate.begin()).toBeNull();
    // Leave room A, come back, and start a second mutation before the first reply lands.
    gate.reset();
    const second = gate.begin()!;
    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.end(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(true);
    expect(gate.begin()).toBeNull();
    expect(gate.end(second)).toBe(true);
    expect(gate.begin()).not.toBeNull();
  });
});

describe("room tasks draft validation", () => {
  const existing = [
    task({ id: taskA, ownerId: ownerA, status: "ready" }),
    task({ id: taskB, ownerId: ownerB, status: "waiting", dependsOn: [taskA] }),
  ];

  it("rejects duplicate owners, missing members, and dependency cycles", () => {
    expect(
      validateRoomTaskDraft({
        draft: {
          ownerId: ownerA,
          deliverable: "Review",
          check: "Diff reviewed",
          paths: [],
          dependsOn: [taskA, taskB],
        },
        tasks: existing,
        members,
      }),
    ).toBe("duplicateOwner");
    expect(
      validateRoomTaskDraft({
        draft: {
          ownerId: ownerC,
          deliverable: "Review",
          check: "Diff reviewed",
          paths: ["src/app.ts"],
          dependsOn: [taskA, taskB],
        },
        tasks: existing,
        members,
      }),
    ).toBeNull();
    expect(
      validateRoomTaskDraft({
        draft: {
          ownerId: "55555555-5555-4555-8555-555555555555",
          deliverable: "Review",
          check: "Diff reviewed",
          paths: [],
          dependsOn: [],
        },
        tasks: existing,
        members,
      }),
    ).toBe("owner");
    expect(dependencyWouldCycle(existing, taskA, [taskB])).toBe(true);
    expect(
      validateRoomTaskDraft({
        draft: {
          ownerId: ownerA,
          deliverable: "Ship the patch",
          check: "Tests pass",
          paths: [],
          dependsOn: [taskB],
        },
        tasks: existing,
        members,
        editingTaskId: taskA,
      }),
    ).toBe("cycle");
  });

  it("parses one path per line, ignores blanks, and keeps commas inside a path", () => {
    expect(parseRoomTaskPaths(" src/a.ts \r\n\n docs/a, b.md \n src/a.ts ")).toEqual([
      "src/a.ts",
      "docs/a, b.md",
    ]);
  });
});

describe("room tasks actions and labels", () => {
  it("blocks start for running and unknown, and blocks every action when read-only", () => {
    const running = task({ id: taskA, ownerId: ownerA, status: "running" });
    const unknown = task({ id: taskB, ownerId: ownerB, status: "unknown" });
    const ready = task({ id: taskC, ownerId: ownerC, status: "ready" });
    const review = task({ id: taskA, ownerId: ownerA, status: "review" });
    expect(
      roomTaskActions(running, {
        readOnly: false,
        unavailable: false,
        busy: false,
        ownerMissing: false,
      }).canStart,
    ).toBe(false);
    expect(
      roomTaskActions(unknown, {
        readOnly: false,
        unavailable: false,
        busy: false,
        ownerMissing: false,
      }).canStart,
    ).toBe(false);
    expect(
      roomTaskActions(ready, {
        readOnly: false,
        unavailable: false,
        busy: false,
        ownerMissing: false,
      }).canStart,
    ).toBe(true);
    expect(
      roomTaskActions(review, {
        readOnly: false,
        unavailable: false,
        busy: false,
        ownerMissing: false,
      }).canAccept,
    ).toBe(true);
    expect(
      roomTaskActions(ready, {
        readOnly: true,
        unavailable: false,
        busy: false,
        ownerMissing: false,
      }),
    ).toEqual({
      canStart: false,
      canRefresh: false,
      canStop: false,
      canAccept: false,
      canEdit: false,
      ownerMissing: false,
    });
  });

  it("offers stop tracking for an unknown dispatch without reopening start", () => {
    const options = { readOnly: false, unavailable: false, busy: false, ownerMissing: false };
    const attempt = {
      requestId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
      ownerId: ownerA,
      threadId: hostThreadIdSchema.parse("thread-attempt"),
      hostId: "local",
      status: "unknown" as const,
      startedAt: 10,
    };
    const unknown = task({ id: taskA, ownerId: ownerA, status: "unknown", attempts: [attempt] });
    const step = {
      ownerId: ownerA,
      deliverable: unknown.deliverable,
      check: unknown.check,
      paths: [],
      dependsOn: [],
    };
    const lost = { ...attempt, threadId: unknown.ownerThreadId, step };
    const recoverable = { ...unknown, attempts: [lost] };
    expect(roomTaskActions(recoverable, options).canAccept).toBe(true);
    expect(roomTaskActions({ ...recoverable, status: "stopped" }, options).canAccept).toBe(true);
    expect(roomTaskActions(recoverable, { ...options, readOnly: true }).canAccept).toBe(false);
    expect(roomTaskActions(recoverable, { ...options, ownerMissing: true }).canAccept).toBe(false);
    expect(
      roomTaskActions({ ...unknown, attempts: [{ ...lost, turnId: "known" }] }, options).canAccept,
    ).toBe(false);
    expect(roomTaskActions(unknown, options)).toMatchObject({
      canAccept: false,
      canStart: false,
      canRefresh: true,
      canStop: true,
      canEdit: false,
    });
    expect(roomTaskActions({ ...unknown, status: "stopped" }, options)).toMatchObject({
      canStart: false,
      canRefresh: true,
      canStop: false,
      canEdit: false,
    });
  });

  it("opens the recorded owner Thread for a muted seat but not a removed or replaced one", () => {
    const result: RoomTasksResult = {
      roomId,
      revision: 1,
      readOnly: false,
      tasks: [task({ id: taskA, ownerId: ownerA, status: "ready" })],
    };
    const derive = (owner: Parameters<typeof deriveRoomTasksView>[1]["members"][number]) =>
      deriveRoomTasksView(result, { members: [owner] }).tasks[0]!;
    const muted = derive({ ...member(ownerA, "Ada"), status: "muted" });
    expect(muted.canOpenOwnerThread).toBe(true);
    expect(muted.ownerMissing).toBe(true);
    expect(muted.actions.canStart).toBe(false);
    expect(derive(member(ownerA, "Ada")).canOpenOwnerThread).toBe(true);
    expect(derive(member(ownerA, "Ada", "removed")).canOpenOwnerThread).toBe(false);
    expect(
      derive({ ...member(ownerA, "Ada"), threadId: "thread-replacement" }).canOpenOwnerThread,
    ).toBe(false);
  });

  it("keeps leader and owner separate and never infers a removed owner from a reused name", () => {
    const result: RoomTasksResult = {
      roomId,
      revision: 4,
      readOnly: false,
      tasks: [
        task({
          id: taskA,
          ownerId: ownerA,
          status: "failed",
          reason: "Turn failed",
          attempts: [
            {
              requestId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
              ownerId: ownerA,
              threadId: hostThreadIdSchema.parse("thread-attempt"),
              hostId: "local",
              status: "failed",
              startedAt: 10,
              reason: "Turn failed",
            },
          ],
        }),
      ],
    };
    const view = deriveRoomTasksView(result, {
      leaderMemberId: ownerB,
      members: [member(ownerA, "Cara", "removed"), member(ownerB, "Bea"), member(ownerC, "Cara")],
    });
    expect(view.leaderId).toBe(ownerB);
    expect(view.leaderName).toBe("Bea");
    expect(view.tasks[0]?.ownerId).toBe(ownerA);
    expect(view.tasks[0]?.ownerName).toBeNull();
    expect(view.tasks[0]?.ownerMissing).toBe(true);
    expect(view.tasks[0]?.ownerThreadId).toBe(result.tasks[0]?.ownerThreadId);
    expect(view.tasks[0]?.statusKey).toBe("tasks.status.failed");
    expect(view.tasks[0]?.actions.canStart).toBe(false);
    expect(view.tasks[0]?.reason).toBe("Turn failed");
  });
});
