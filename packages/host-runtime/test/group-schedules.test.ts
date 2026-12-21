import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeNextGroupScheduleRunAt,
  parseGroupCronExpression,
  type GroupMember,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { GroupScheduleManager } from "../src/group-schedules.js";

const TEST_ROOM_ID = "11111111-1111-4111-8111-111111111111";
const TEST_MEMBER_ID = "22222222-2222-4222-8222-222222222222";

function makeRoom(overrides: Partial<GroupRoom> = {}): GroupRoom {
  const member: GroupMember = {
    memberId: TEST_MEMBER_ID,
    threadId: "thr-1",
    handle: "scout",
    displayName: "Scout",
    harnessId: "codex",
    status: "active",
    joinedAtSeq: 0,
    lastDeliveredSeq: 0,
    lastRosterVersion: 1,
    lastMemoryVersion: 0,
    createdAt: 1_700_000_000_000,
  };
  return {
    roomId: TEST_ROOM_ID,
    title: "Test Room",
    defaultCwd: "/tmp/test",
    unmentionedPolicy: "none",
    allowAgentMentions: true,
    maxAgentHops: 10,
    lastSeq: 0,
    rosterVersion: 1,
    memoryVersion: 0,
    humanEpoch: 0,
    pendingWakes: [],
    members: [member],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("group-schedules cron parser and next-run math", () => {
  it("parses valid 5-field cron expressions including ranges, steps, lists, and Sunday 0/7", () => {
    const parsed = parseGroupCronExpression("*/15 9-17 * * 1-5,7");
    expect(parsed).not.toBeNull();
    expect([...parsed!.minutes]).toEqual([0, 15, 30, 45]);
    expect([...parsed!.hours]).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(parsed!.daysOfWeek.has(0)).toBe(true);
    expect(parsed!.daysOfWeek.has(5)).toBe(true);
    expect(parsed!.daysOfWeek.has(6)).toBe(false);
  });

  it("rejects malformed cron expressions", () => {
    expect(parseGroupCronExpression("0 9 * *")).toBeNull();
    expect(parseGroupCronExpression("60 9 * * *")).toBeNull();
    expect(parseGroupCronExpression("0 25 * * *")).toBeNull();
    expect(parseGroupCronExpression("*/0 * * * *")).toBeNull();
    expect(parseGroupCronExpression("not a cron")).toBeNull();
  });

  it("computes next run time for interval, daily cron, and leap-day cron schedules", () => {
    const base = new Date(2026, 11, 21, 9, 10, 30).getTime();
    expect(
      computeNextGroupScheduleRunAt({ enabled: true, kind: "interval", intervalMinutes: 30 }, base),
    ).toBe(base + 30 * 60_000);
    expect(
      computeNextGroupScheduleRunAt(
        { enabled: false, kind: "interval", intervalMinutes: 30 },
        base,
      ),
    ).toBeUndefined();

    const nextCron = computeNextGroupScheduleRunAt(
      { enabled: true, kind: "cron", cronExpr: "0 10 * * *" },
      base,
    );
    expect(nextCron).toBe(new Date(2026, 11, 21, 10, 0, 0, 0).getTime());

    const nextLeapDay = computeNextGroupScheduleRunAt(
      { enabled: true, kind: "cron", cronExpr: "0 9 29 2 *" },
      new Date(2026, 2, 1, 0, 0, 0).getTime(),
    );
    expect(nextLeapDay).toBe(new Date(2028, 1, 29, 9, 0, 0, 0).getTime());
  });
});

describe("GroupScheduleManager", () => {
  it("creates, persists, reloads without backfilling missed runs, skips busy/muted members, and logs runs", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "ch-group-sched-"));
    try {
      let now = 1_700_000_000_000;
      let busy = false;
      const room = makeRoom();
      const dispatched: string[] = [];
      let seq = 10;

      const makeManager = () =>
        new GroupScheduleManager({
          dataDir: tmp,
          now: () => now,
          getRoom: async (id) => (id === room.roomId ? room : null),
          isMemberBusy: () => busy,
          dispatchScheduleWake: async (_r, member, schedule) => {
            dispatched.push(`${member.handle}:${schedule.name}`);
            return { messageSeq: ++seq };
          },
          onChanged: () => {},
        });

      const mgr = makeManager();
      const created = await mgr.create({
        roomId: room.roomId,
        memberId: TEST_MEMBER_ID,
        name: "Hourly Patrol",
        prompt: "Check build status and summarize.",
        kind: "interval",
        intervalMinutes: 10,
        skipIfBusy: true,
      });
      expect(created.schedule.enabled).toBe(true);
      expect(created.schedule.nextRunAt).toBe(now + 10 * 60_000);

      // Simulate restart after being offline past the scheduled run -> schedules next future slot instead of backfilling.
      now += 60 * 60_000;
      const reloaded = makeManager();
      const listed = await reloaded.list({ roomId: room.roomId });
      expect(listed.schedules).toHaveLength(1);
      expect(listed.schedules[0]!.name).toBe("Hourly Patrol");
      expect(listed.schedules[0]!.nextRunAt).toBe(now + 10 * 60_000);
      await reloaded.tick();
      expect(dispatched).toHaveLength(0);

      // Advance time past due while busy -> skipped_busy.
      busy = true;
      now += 11 * 60_000;
      await reloaded.tick();
      expect(dispatched).toHaveLength(0);
      const logsAfterSkip = await reloaded.logs({ roomId: room.roomId });
      expect(logsAfterSkip.logs[0]?.status).toBe("skipped_busy");

      // Muted member logs error without deleting the schedule.
      busy = false;
      room.members[0] = { ...room.members[0]!, status: "muted" };
      now += 11 * 60_000;
      await reloaded.tick();
      expect(dispatched).toHaveLength(0);
      expect((await reloaded.logs({ roomId: room.roomId })).logs[0]?.status).toBe("error");
      expect((await reloaded.list({ roomId: room.roomId })).schedules).toHaveLength(1);

      // Restoring member to active dispatches on next due tick and increments runCount.
      room.members[0] = { ...room.members[0]!, status: "active" };
      now += 11 * 60_000;
      await reloaded.tick();
      expect(dispatched).toEqual(["scout:Hourly Patrol"]);
      const logsAfterRun = await reloaded.logs({ roomId: room.roomId });
      expect(logsAfterRun.logs[0]?.status).toBe("ok");
      expect(logsAfterRun.logs[0]?.messageSeq).toBe(11);

      // Manual run works immediately.
      const manual = await reloaded.run({
        roomId: room.roomId,
        scheduleId: created.schedule.scheduleId,
      });
      expect(manual.log.trigger).toBe("manual");
      expect(manual.log.status).toBe("ok");
      expect(manual.schedule.runCount).toBe(2);

      // Removing member cleans up its schedules.
      reloaded.cleanupMember(room.roomId, TEST_MEMBER_ID);
      expect((await reloaded.list({ roomId: room.roomId })).schedules).toHaveLength(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("revalidates timer due items against concurrent disable/delete and suppresses logs after room cleanup", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "ch-group-sched-race-"));
    try {
      let now = 1_700_000_000_000;
      const room = makeRoom();
      const dispatched: string[] = [];
      let mgr!: GroupScheduleManager;
      let secondId = "";

      mgr = new GroupScheduleManager({
        dataDir: tmp,
        now: () => now,
        getRoom: async (id) => (id === room.roomId ? room : null),
        isMemberBusy: () => false,
        dispatchScheduleWake: async (_r, _m, schedule) => {
          dispatched.push(schedule.name);
          if (schedule.name === "First" && secondId) {
            await mgr.update({ roomId: room.roomId, scheduleId: secondId, enabled: false });
          }
          if (schedule.name === "RoomDeleted") {
            mgr.cleanupRoom(room.roomId);
          }
          return { messageSeq: 1 };
        },
        onChanged: () => {},
      });

      await mgr.create({
        roomId: room.roomId,
        memberId: TEST_MEMBER_ID,
        name: "First",
        prompt: "run first",
        kind: "interval",
        intervalMinutes: 5,
      });
      const second = await mgr.create({
        roomId: room.roomId,
        memberId: TEST_MEMBER_ID,
        name: "Second",
        prompt: "run second",
        kind: "interval",
        intervalMinutes: 5,
      });
      secondId = second.schedule.scheduleId;

      now += 6 * 60_000;
      await mgr.tick();
      expect(dispatched).toEqual(["First"]);

      const third = await mgr.create({
        roomId: room.roomId,
        memberId: TEST_MEMBER_ID,
        name: "RoomDeleted",
        prompt: "trigger cleanup mid-flight",
        kind: "interval",
        intervalMinutes: 5,
      });
      await mgr.run({ roomId: room.roomId, scheduleId: third.schedule.scheduleId });
      expect((await mgr.logs({ roomId: room.roomId })).logs).toHaveLength(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("refuses to overwrite corrupt store files and rolls back memory on persist failure", async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), "ch-group-sched-corrupt-"));
    try {
      const storePath = path.join(tmp, "group-schedules.json");
      writeFileSync(storePath, "{corrupt json", "utf8");
      const room = makeRoom();
      const diagnostics: unknown[] = [];

      const mgr = new GroupScheduleManager({
        dataDir: tmp,
        getRoom: async (id) => (id === room.roomId ? room : null),
        isMemberBusy: () => false,
        dispatchScheduleWake: async () => ({ messageSeq: 1 }),
        onChanged: () => {},
        diagnose: (error) => diagnostics.push(error),
      });

      await expect(
        mgr.create({
          roomId: room.roomId,
          memberId: TEST_MEMBER_ID,
          name: "Should Fail",
          prompt: "do not wipe store",
          kind: "interval",
          intervalMinutes: 10,
        }),
      ).rejects.toThrow(/load failure/i);

      expect(readFileSync(storePath, "utf8")).toBe("{corrupt json");
      expect((await mgr.list({ roomId: room.roomId })).schedules).toHaveLength(0);
      expect(diagnostics.length).toBeGreaterThan(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
