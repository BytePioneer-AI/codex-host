import { randomUUID } from "node:crypto";
import { appendFile, mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  harnessIdSchema,
  hostThreadIdSchema,
  type ScheduleRecord,
  type ScheduleRunRecord,
} from "@codexhost/shared-contracts";
import { MappingStore } from "../src/index.js";

const tempDirs: string[] = [];

async function createStore() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-schedules-store-"));
  tempDirs.push(dir);
  const store = new MappingStore({ directory: dir });
  await store.initialize();
  return { dir, store };
}

function makeSchedule(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  const now = Date.parse("2026-06-15T10:00:00Z");
  return {
    formatVersion: 1,
    id: randomUUID(),
    name: "Check status",
    prompt: "Run status check",
    enabled: true,
    status: "active",
    trigger: { kind: "every", intervalMinutes: 15, anchorAt: now, timezone: "UTC" },
    target: { kind: "thread", threadId: "thread-1" },
    busyPolicy: "queue",
    misfirePolicy: "skip",
    silentNoReply: true,
    completedRuns: 0,
    consecutiveFailures: 0,
    runNumber: 0,
    checkedThrough: now,
    nextRunAt: now + 15 * 60_000,
    createdBy: "user",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function makeRun(
  scheduleId: string,
  runNumber: number,
  overrides: Partial<ScheduleRunRecord> = {},
): ScheduleRunRecord {
  const base = Date.parse("2026-06-15T10:00:00Z") + runNumber * 60_000;
  return {
    runId: randomUUID(),
    runNumber,
    scheduleId,
    triggerKind: "scheduled",
    scheduledFor: base,
    startedAt: base,
    finishedAt: base + 1_000,
    status: "completed",
    ...overrides,
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("MappingStore schedules persistence", () => {
  it("does not create an empty schedules directory on startup or empty reads", async () => {
    const { dir, store } = await createStore();
    try {
      expect(await store.listSchedules()).toEqual([]);
      await expect(stat(path.join(dir, "schedules"))).rejects.toThrow();
    } finally {
      await store.close();
    }
  });

  it("atomically saves, loads, updates, and deletes schedules with UUIDv4 validation", async () => {
    const { store } = await createStore();
    try {
      const record = makeSchedule();
      await store.saveSchedule(record);
      expect(await store.getSchedule(record.id)).toEqual(record);
      expect(await store.getSchedule("../evil")).toBeNull();

      const updated = { ...record, name: "Updated", updatedAt: record.updatedAt + 5_000 };
      await store.saveSchedule(updated);
      expect((await store.getSchedule(record.id))?.name).toBe("Updated");
      expect((await store.listSchedules()).map((s) => s.id)).toEqual([record.id]);

      expect(await store.deleteSchedule(record.id)).toBe(true);
      expect(await store.getSchedule(record.id)).toBeNull();
      expect(await store.deleteSchedule(record.id)).toBe(false);
    } finally {
      await store.close();
    }
  });

  it("prunes terminal runs beyond 100 oldest-first while never dropping queued or running runs", async () => {
    const { dir, store } = await createStore();
    try {
      const schedule = makeSchedule();
      await store.saveSchedule(schedule);

      const activeQueued = makeRun(schedule.id, 1, { status: "queued", finishedAt: undefined });
      const activeRunning = makeRun(schedule.id, 2, { status: "running", finishedAt: undefined });
      const mailboxQueued = makeRun(schedule.id, 3, {
        status: "queued",
        finishedAt: Date.parse("2026-06-15T10:03:00Z"),
        summary: "Queued in busy thread mailbox",
      });
      await store.appendScheduleRun(activeQueued);
      await store.appendScheduleRun(activeRunning);
      await store.appendScheduleRun(mailboxQueued);

      for (let i = 4; i <= 107; i += 1) {
        await store.appendScheduleRun(makeRun(schedule.id, i, { status: "completed" }));
      }

      // Inject a corrupt JSONL line to verify tolerant reading
      await appendFile(path.join(dir, "schedules", `${schedule.id}.runs.jsonl`), "{not-json\n");

      const allRuns = await store.listScheduleRuns(schedule.id);
      // 2 active + 100 newest terminal = 102
      expect(allRuns).toHaveLength(102);
      // Newest first
      expect(allRuns[0]!.runNumber).toBe(107);
      // Active runs are preserved even though they are the oldest
      expect(allRuns.some((r) => r.runId === activeQueued.runId && r.status === "queued")).toBe(
        true,
      );
      expect(allRuns.some((r) => r.runId === activeRunning.runId && r.status === "running")).toBe(
        true,
      );
      // Oldest 5 terminal runs (3..7) were pruned; run 8 is the oldest retained terminal run
      expect(allRuns.some((r) => r.runNumber === 7)).toBe(false);
      expect(allRuns.some((r) => r.runNumber === 8)).toBe(true);

      // Append a fresh mailbox-queued run (with finishedAt) so we verify startup recovery leaves it intact
      const recentMailboxQueued = makeRun(schedule.id, 108, {
        status: "queued",
        finishedAt: Date.parse("2026-06-15T11:55:00Z"),
        summary: "Queued in busy thread mailbox",
      });
      await store.appendScheduleRun(recentMailboxQueued);

      // Respects limit
      const top3 = await store.listScheduleRuns(schedule.id, { limit: 3 });
      expect(top3.map((r) => r.runNumber)).toEqual([108, 107, 106]);

      // Startup recovery marks both running and unstarted queued runs -> interrupted,
      // while leaving already-finished mailbox-queued runs untouched.
      const interrupted = await store.markRunningScheduleRunsInterrupted(
        Date.parse("2026-06-15T12:00:00Z"),
      );
      expect(interrupted).toHaveLength(2);
      expect(interrupted.map((r) => r.runId)).toEqual([activeQueued.runId, activeRunning.runId]);
      expect(interrupted.every((r) => r.status === "interrupted")).toBe(true);
      const afterRecovery = await store.listScheduleRuns(schedule.id);
      // Once activeQueued and activeRunning become terminal interrupted runs, pruning keeps
      // the 100 newest terminal runs including recentMailboxQueued.
      expect(afterRecovery).toHaveLength(100);
      expect(afterRecovery.find((r) => r.runId === recentMailboxQueued.runId)?.status).toBe(
        "queued",
      );
    } finally {
      await store.close();
    }
  });

  it("coalesces consecutive identical skipped_* runs and accumulates occurrenceCount", async () => {
    const { store } = await createStore();
    try {
      const schedule = makeSchedule();
      await store.saveSchedule(schedule);

      const skip1 = await store.appendOrCoalesceSkipScheduleRun(
        makeRun(schedule.id, 1, {
          status: "skipped_missed",
          summary: "Missed scheduled run window",
        }),
      );
      expect(skip1.occurrenceCount).toBe(1);

      const skip2 = await store.appendOrCoalesceSkipScheduleRun(
        makeRun(schedule.id, 2, {
          status: "skipped_missed",
          summary: "Missed scheduled run window",
        }),
      );
      expect(skip2.occurrenceCount).toBe(2);
      expect(skip2.runId).toBe(skip1.runId);
      expect(skip2.runNumber).toBe(2);

      // Placeholder replacement before coalescing
      const placeholder = makeRun(schedule.id, 3, { status: "queued", finishedAt: undefined });
      await store.appendScheduleRun(placeholder);
      const skip3 = await store.appendOrCoalesceSkipScheduleRun(
        makeRun(schedule.id, 3, {
          status: "skipped_missed",
          summary: "Missed scheduled run window",
        }),
        { replaceRunId: placeholder.runId },
      );
      expect(skip3.occurrenceCount).toBe(3);

      // Different skip status does NOT coalesce into previous
      const busySkip = await store.appendOrCoalesceSkipScheduleRun(
        makeRun(schedule.id, 4, {
          status: "skipped_busy",
          summary: "Skipped because target thread is busy",
        }),
      );
      expect(busySkip.occurrenceCount).toBe(1);

      const runs = await store.listScheduleRuns(schedule.id);
      expect(runs).toHaveLength(2);
      expect(runs[0]!.status).toBe("skipped_busy");
      expect(runs[1]!.status).toBe("skipped_missed");
      expect(runs[1]!.occurrenceCount).toBe(3);
    } finally {
      await store.close();
    }
  });

  it("persists optional scheduleRef and showInSidebar on External Thread records", async () => {
    const { store } = await createStore();
    try {
      const scheduleId = randomUUID();
      const threadId = hostThreadIdSchema.parse(`sched-thread-${randomUUID()}`);
      const created = await store.createProvisional({
        hostThreadId: threadId,
        createRequestId: randomUUID(),
        harnessId: harnessIdSchema.parse("claude-code"),
        cwd: "/tmp/demo",
        title: "Scheduled check #1",
        transportModelId: "codexhost:claude-code",
        ephemeral: false,
        historyMode: "paginated",
        showInSidebar: false,
        scheduleRef: { scheduleId, runId: "run-1", runNumber: 1 },
      });
      expect(created.showInSidebar).toBe(false);
      expect(created.scheduleRef).toEqual({ scheduleId, runId: "run-1", runNumber: 1 });

      const loaded = await store.getThread(threadId);
      expect(loaded?.showInSidebar).toBe(false);
      expect(loaded?.scheduleRef).toEqual({ scheduleId, runId: "run-1", runNumber: 1 });
    } finally {
      await store.close();
    }
  });
});
