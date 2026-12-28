import { describe, expect, it } from "vitest";
import type { ScheduleRecord, ScheduleTarget } from "@codexhost/shared-contracts/schedules";
import {
  resolveGroupHeaderSchedules,
  resolveSessionHeaderSchedules,
} from "../src/client/schedules/header-visibility.ts";

function makeSchedule(id: string, target: ScheduleTarget): ScheduleRecord {
  return {
    formatVersion: 1,
    id,
    name: `Schedule ${id}`,
    prompt: "Check status",
    enabled: true,
    status: "active",
    trigger: {
      kind: "every",
      intervalMinutes: 60,
      timezone: "UTC",
    },
    target,
    busyPolicy: "skip",
    misfirePolicy: "skip",
    silentNoReply: false,
    completedRuns: 0,
    consecutiveFailures: 0,
    runNumber: 0,
    checkedThrough: 0,
    nextRunAt: 1_700_000_000_000,
    createdBy: "user",
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

describe("resolveSessionHeaderSchedules", () => {
  const threadSchedule = makeSchedule("sched-thread", {
    kind: "thread",
    threadId: "thread-bound",
  });
  const perRunSchedule = makeSchedule("sched-per-run", {
    kind: "new_thread",
    sessionMode: "per_run",
    cwd: "/tmp/demo",
  });
  const byId = new Map<string, ScheduleRecord>([
    [threadSchedule.id, threadSchedule],
    [perRunSchedule.id, perRunSchedule],
  ]);
  const byThreadId = new Map<string, readonly ScheduleRecord[]>([
    ["thread-bound", [threadSchedule]],
  ]);

  it("returns empty for regular sessions without bound schedules or scheduleRef", () => {
    expect(
      resolveSessionHeaderSchedules({
        sessionId: "thread-normal",
        sessionBlank: false,
        status: "ready",
        byId,
        byThreadId,
      }),
    ).toEqual([]);
  });

  it("returns bound schedules matched via byThreadId", () => {
    expect(
      resolveSessionHeaderSchedules({
        sessionId: "thread-bound",
        sessionBlank: false,
        status: "ready",
        byId,
        byThreadId,
      }),
    ).toEqual([threadSchedule]);
  });

  it("includes existing schedule resolved via scheduleRef when not in byThreadId", () => {
    expect(
      resolveSessionHeaderSchedules({
        sessionId: "thread-run-1",
        sessionBlank: false,
        status: "ready",
        scheduleRefId: perRunSchedule.id,
        byId,
        byThreadId,
      }),
    ).toEqual([perRunSchedule]);
  });

  it("deduplicates when both byThreadId and scheduleRef point to the same schedule", () => {
    expect(
      resolveSessionHeaderSchedules({
        sessionId: "thread-bound",
        sessionBlank: false,
        status: "ready",
        scheduleRefId: threadSchedule.id,
        byId,
        byThreadId,
      }),
    ).toEqual([threadSchedule]);
  });

  it("merges distinct byThreadId and scheduleRef schedules", () => {
    expect(
      resolveSessionHeaderSchedules({
        sessionId: "thread-bound",
        sessionBlank: false,
        status: "ready",
        scheduleRefId: perRunSchedule.id,
        byId,
        byThreadId,
      }),
    ).toEqual([threadSchedule, perRunSchedule]);
  });

  it("hides when scheduleRef points to a deleted schedule, or session is blank, draft, or unsupported", () => {
    expect(
      resolveSessionHeaderSchedules({
        sessionId: "thread-orphaned",
        sessionBlank: false,
        status: "ready",
        scheduleRefId: "sched-deleted",
        byId,
        byThreadId,
      }),
    ).toEqual([]);
    expect(
      resolveSessionHeaderSchedules({
        sessionId: "thread-bound",
        sessionBlank: true,
        status: "ready",
        byId,
        byThreadId,
      }),
    ).toEqual([]);
    expect(
      resolveSessionHeaderSchedules({
        sessionId: "draft-123",
        sessionBlank: false,
        status: "ready",
        scheduleRefId: perRunSchedule.id,
        byId,
        byThreadId,
      }),
    ).toEqual([]);
    expect(
      resolveSessionHeaderSchedules({
        sessionId: "thread-bound",
        sessionBlank: false,
        status: "unsupported",
        byId,
        byThreadId,
      }),
    ).toEqual([]);
  });
});

describe("resolveGroupHeaderSchedules", () => {
  const groupSchedule = makeSchedule("sched-group", {
    kind: "group",
    roomId: "room-scheduled",
    mentionMode: "room_default",
  });
  const byRoomId = new Map<string, readonly ScheduleRecord[]>([
    ["room-scheduled", [groupSchedule]],
  ]);

  it("returns empty for rooms without bound schedules, missing binding, or unsupported status", () => {
    expect(
      resolveGroupHeaderSchedules({
        roomId: "room-normal",
        hasBinding: true,
        status: "ready",
        byRoomId,
      }),
    ).toEqual([]);
    expect(
      resolveGroupHeaderSchedules({
        roomId: "room-scheduled",
        hasBinding: false,
        status: "ready",
        byRoomId,
      }),
    ).toEqual([]);
    expect(
      resolveGroupHeaderSchedules({
        roomId: "room-scheduled",
        hasBinding: true,
        status: "unsupported",
        byRoomId,
      }),
    ).toEqual([]);
  });

  it("returns bound schedules for scheduled group rooms", () => {
    expect(
      resolveGroupHeaderSchedules({
        roomId: "room-scheduled",
        hasBinding: true,
        status: "ready",
        byRoomId,
      }),
    ).toEqual([groupSchedule]);
  });
});
