import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MappingStore } from "@codexhost/mapping-store";
import {
  SCHEDULES_CREATE_METHOD,
  SCHEDULES_LIST_METHOD,
  SCHEDULES_PAUSE_METHOD,
  SCHEDULES_RESET_BINDING_METHOD,
  SCHEDULES_RESUME_METHOD,
  SCHEDULES_RUNS_LIST_METHOD,
  SCHEDULES_RUN_NOW_METHOD,
  SCHEDULES_UPDATE_METHOD,
  hostThreadIdSchema,
  parseGroupContextMessage,
  parseScheduleDeliveryMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { DelegationWatchService } from "../src/delegation-watch.js";
import {
  AUTOMATIC_THREAD_DELIVERY,
  DelegationControlError,
  type DelegationStartInput,
  type DelegationStartResult,
  type DelegationThreadSnapshot,
  type ThreadSendInput,
  type ThreadSendResult,
} from "../src/delegation-types.js";
import { packGroupContextWithImages } from "../src/group-context-packer.js";
import { GroupRoomHost } from "../src/group-room-host.js";
import {
  officialDelegationPermissionSettings,
  startOfficialDelegationThread,
  validateScheduleWorkingDirectory,
} from "../src/schedule-host-bridge.js";
import { ScheduleEngine } from "../src/schedule-engine.js";
import { handleScheduleRequest } from "../src/schedule-requests.js";

const tempDirs: string[] = [];

async function createStore() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-schedule-engine-"));
  tempDirs.push(dir);
  const store = new MappingStore({ directory: dir });
  await store.initialize();
  return store;
}

function completedSnapshot(
  threadId: string,
  turnId: string,
  text = "Done",
): DelegationThreadSnapshot {
  return {
    threadId,
    harnessId: "codex",
    status: "completed",
    turn: { turnId, status: "completed" },
    matchedTurns: [{ turnId, status: "completed" }],
    progress: [],
    result: { availability: "available", text },
  };
}

function runningSnapshot(threadId: string, turnId: string): DelegationThreadSnapshot {
  return {
    threadId,
    harnessId: "codex",
    status: "running",
    turn: { turnId, status: "running" },
    matchedTurns: [{ turnId, status: "running" }],
    progress: [],
    result: { availability: "pending" },
  };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ScheduleEngine & delivery integration", () => {
  it("arms zero timers when no active schedules exist and marks leftover running runs interrupted on startup", async () => {
    const store = await createStore();
    try {
      const baseNow = Date.parse("2026-06-15T10:00:00Z");
      const engine0 = new ScheduleEngine({
        store,
        now: () => baseNow,
        sendDirectThread: async () => {
          throw new Error("unused");
        },
        startNewThread: async () => {
          throw new Error("unused");
        },
        readThread: async () => {
          throw new Error("unused");
        },
        postGroupMessage: async () => {
          throw new Error("unused");
        },
      });
      await engine0.start();
      expect(engine0.hasActiveTimer).toBe(false);
      engine0.close();

      // Seed a paused schedule with a leftover running run from before restart
      const scheduleId = randomUUID();
      const leftover = await store.saveSchedule({
        formatVersion: 1,
        id: scheduleId,
        name: "Leftover",
        prompt: "ping",
        enabled: false,
        status: "paused",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: baseNow, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-1" },
        busyPolicy: "queue",
        misfirePolicy: "skip",
        silentNoReply: true,
        completedRuns: 0,
        consecutiveFailures: 0,
        runNumber: 1,
        checkedThrough: baseNow,
        nextRunAt: null,
        lastRunAt: baseNow,
        lastRunStatus: "running",
        createdBy: "user",
        createdAt: baseNow,
        updatedAt: baseNow,
      });
      await store.appendScheduleRun({
        runId: "leftover-run",
        runNumber: 1,
        scheduleId,
        triggerKind: "scheduled",
        scheduledFor: baseNow,
        startedAt: baseNow,
        status: "running",
      });

      // Older Hosts could persist active schedules whose new run cap was already reached.
      const exhaustedId = randomUUID();
      await store.saveSchedule({
        ...leftover,
        id: exhaustedId,
        name: "Exhausted",
        enabled: true,
        status: "active",
        maxRuns: 1,
        completedRuns: 1,
        nextRunAt: baseNow + 10 * 60_000,
        lastRunStatus: "completed",
      });

      const engine1 = new ScheduleEngine({
        store,
        now: () => baseNow + 60_000,
        sendDirectThread: async () => {
          throw new Error("unused");
        },
        startNewThread: async () => {
          throw new Error("unused");
        },
        readThread: async () => {
          throw new Error("unused");
        },
        postGroupMessage: async () => {
          throw new Error("unused");
        },
      });
      await engine1.start();
      expect(engine1.hasActiveTimer).toBe(false);
      const runs = await store.listScheduleRuns(scheduleId);
      expect(runs[0]!.status).toBe("interrupted");
      expect((await store.getSchedule(scheduleId))?.lastRunStatus).toBe("interrupted");
      expect(await store.getSchedule(exhaustedId)).toMatchObject({
        status: "completed",
        enabled: false,
        nextRunAt: null,
        completedRuns: 1,
        lastRunStatus: "completed",
      });
      engine1.close();
    } finally {
      await store.close();
    }
  });

  it("skips misfired runs (>60s late), jumps recurring schedules forward, and completes expired once schedules", async () => {
    const store = await createStore();
    let nowMs = Date.parse("2026-06-15T10:00:00Z");
    const sent: string[] = [];
    const engine = new ScheduleEngine({
      store,
      now: () => nowMs,
      pollTurnIntervalMs: 10,
      sendDirectThread: async ({ threadId }) => {
        sent.push(threadId);
        return {
          threadId,
          turnId: "turn-1",
          harnessId: "codex",
          status: "running",
          next: { read: "", wait: "" },
        };
      },
      startNewThread: async () => {
        throw new Error("unused");
      },
      readThread: async ({ threadId }) => completedSnapshot(threadId, "turn-1"),
      postGroupMessage: async () => {
        throw new Error("unused");
      },
    });
    try {
      await engine.start();
      const { schedule: recurring } = await engine.create({
        name: "Every 10m",
        prompt: "check",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-recurring" },
      });
      const { schedule: once } = await engine.create({
        name: "One shot",
        prompt: "once",
        trigger: { kind: "once", runAt: nowMs + 5 * 60_000, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-once" },
      });
      expect(engine.hasActiveTimer).toBe(true);

      // Jump 2 hours offline
      nowMs += 2 * 60 * 60_000;
      await engine.tickNow();
      await engine.waitForIdle();

      expect(sent).toEqual([]);
      const updatedOnce = (await engine.get({ id: once.id })).schedule!;
      expect(updatedOnce.status).toBe("completed");
      expect(updatedOnce.enabled).toBe(false);
      expect(updatedOnce.nextRunAt).toBeNull();
      expect(updatedOnce.lastRunStatus).toBe("skipped_missed");

      const updatedRecurring = (await engine.get({ id: recurring.id })).schedule!;
      expect(updatedRecurring.status).toBe("active");
      expect(updatedRecurring.nextRunAt).toBe(nowMs + 10 * 60_000);
      expect(updatedRecurring.lastRunStatus).toBe("skipped_missed");
      const runs = await engine.listRuns({ scheduleId: recurring.id });
      expect(runs.runs[0]!.status).toBe("skipped_missed");
      expect(runs.runs[0]!.occurrenceCount).toBe(1);
    } finally {
      engine.close();
      await store.close();
    }
  });

  it("auto-pauses after 5 consecutive hard failures without consuming maxRuns, and resets on resume", async () => {
    const store = await createStore();
    let nowMs = Date.parse("2026-06-15T10:00:00Z");
    let shouldFail = true;
    const engine = new ScheduleEngine({
      store,
      now: () => nowMs,
      pollTurnIntervalMs: 10,
      sendDirectThread: async ({ threadId }) => {
        if (shouldFail) throw new Error("transient harness crash");
        return {
          threadId,
          turnId: "turn-ok",
          harnessId: "codex",
          status: "running",
          next: { read: "", wait: "" },
        };
      },
      startNewThread: async () => {
        throw new Error("unused");
      },
      readThread: async ({ threadId }) => completedSnapshot(threadId, "turn-ok", "[[NO_REPLY]]"),
      postGroupMessage: async () => {
        throw new Error("unused");
      },
    });
    try {
      await engine.start();
      const { schedule } = await engine.create({
        name: "Flaky",
        prompt: "check",
        trigger: { kind: "every", intervalMinutes: 5, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-flaky" },
        maxRuns: 1,
        silentNoReply: true,
      });

      for (let i = 1; i <= 5; i += 1) {
        nowMs += 5 * 60_000;
        await engine.tickNow();
        await engine.waitForIdle();
      }

      const tripped = (await engine.get({ id: schedule.id })).schedule!;
      expect(tripped.consecutiveFailures).toBe(5);
      expect(tripped.completedRuns).toBe(0);
      expect(tripped.status).toBe("auto_paused");
      expect(tripped.enabled).toBe(false);

      // Resume resets consecutiveFailures & checkedThrough
      shouldFail = false;
      nowMs += 60_000;
      const { schedule: resumed } = await engine.resume({ id: schedule.id });
      expect(resumed.status).toBe("active");
      expect(resumed.consecutiveFailures).toBe(0);
      expect(resumed.checkedThrough).toBe(nowMs);

      nowMs = resumed.nextRunAt!;
      await engine.tickNow();
      await engine.waitForIdle();

      const finished = (await engine.get({ id: schedule.id })).schedule!;
      expect(finished.completedRuns).toBe(1);
      expect(finished.status).toBe("completed");
      expect(finished.lastRunStatus).toBe("completed_silent");
    } finally {
      engine.close();
      await store.close();
    }
  });

  it.each(["completed", "failed", "interrupted"] as const)(
    "keeps the new time of a one-time schedule moved while its run was going (%s)",
    async (outcome) => {
      const store = await createStore();
      let nowMs = Date.parse("2026-06-15T10:00:00Z");
      let finished = false;
      const engine = new ScheduleEngine({
        store,
        now: () => nowMs,
        pollTurnIntervalMs: 10,
        sendDirectThread: async ({ threadId }) => ({
          threadId,
          turnId: "turn-1",
          harnessId: "codex",
          status: "running",
          next: { read: "", wait: "" },
        }),
        startNewThread: async () => {
          throw new Error("unused");
        },
        readThread: async ({ threadId }) =>
          finished
            ? {
                ...completedSnapshot(threadId, "turn-1"),
                status: outcome,
                turn: { turnId: "turn-1", status: outcome },
                matchedTurns: [{ turnId: "turn-1", status: outcome }],
              }
            : runningSnapshot(threadId, "turn-1"),
        postGroupMessage: async () => {
          throw new Error("unused");
        },
      });
      try {
        await engine.start();
        const { schedule } = await engine.create({
          name: "One shot",
          prompt: "once",
          trigger: { kind: "once", runAt: nowMs + 60_000, timezone: "UTC" },
          target: { kind: "thread", threadId: "t-once" },
        });
        nowMs += 60_000;
        await engine.tickNow();
        await vi.waitFor(async () => {
          expect((await engine.get({ id: schedule.id })).schedule?.lastRunStatus).toBe("running");
        });

        const runAt = nowMs + 60 * 60_000;
        await engine.update({
          id: schedule.id,
          trigger: { kind: "once", runAt, timezone: "UTC" },
        });
        finished = true;
        await engine.waitForIdle();

        expect((await engine.get({ id: schedule.id })).schedule).toMatchObject({
          status: "active",
          enabled: true,
          nextRunAt: runAt,
          lastRunStatus: outcome,
        });

        nowMs = runAt;
        await engine.tickNow();
        await engine.waitForIdle();
        expect((await engine.get({ id: schedule.id })).schedule).toMatchObject({
          status: "completed",
          enabled: false,
          nextRunAt: null,
          runNumber: 2,
        });
      } finally {
        engine.close();
        await store.close();
      }
    },
  );

  it("coalesces busy direct-thread deliveries via DelegationWatchService.mail dedupeKey and delivers once idle", async () => {
    const store = await createStore();
    let nowMs = Date.parse("2026-06-15T10:00:00Z");
    let busy = true;
    const deliveredMessages: ThreadSendInput[] = [];
    const watchService = new DelegationWatchService(
      {
        read: async ({ threadId }) =>
          busy ? runningSnapshot(threadId, "busy-turn") : completedSnapshot(threadId, "busy-turn"),
        send: async (input) => {
          if (busy) throw new DelegationControlError("THREAD_BUSY", "Thread is busy");
          deliveredMessages.push(input);
          return {
            threadId: input.threadId,
            turnId: `turn-${deliveredMessages.length}`,
            harnessId: "codex",
            status: "running",
            next: { read: "", wait: "" },
          };
        },
      },
      { pollIntervalMs: 50 },
    );

    const directSends: { threadId: string; message: string }[] = [];
    const engine = new ScheduleEngine({
      store,
      now: () => nowMs,
      pollTurnIntervalMs: 10,
      sendDirectThread: async (input) => {
        directSends.push(input);
        if (busy) throw new DelegationControlError("THREAD_BUSY", "Thread is busy");
        return {
          threadId: input.threadId,
          turnId: "direct-turn",
          harnessId: "codex",
          status: "running",
          next: { read: "", wait: "" },
        };
      },
      mailDirectThread: (input) =>
        watchService.mail({
          threadId: input.threadId,
          message: input.message,
          from: input.callerThreadId,
          dedupeKey: input.dedupeKey,
        }),
      startNewThread: async () => {
        throw new Error("unused");
      },
      readThread: async ({ threadId }) => completedSnapshot(threadId, "direct-turn"),
      postGroupMessage: async () => {
        throw new Error("unused");
      },
    });
    try {
      await engine.start();
      const { schedule } = await engine.create({
        name: "Busy target",
        prompt: "Ping busy thread",
        trigger: { kind: "every", intervalMinutes: 5, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-busy" },
        busyPolicy: "queue",
      });

      // Fire twice while thread is busy -> must coalesce into a single pending mailbox entry
      nowMs += 5 * 60_000;
      await engine.tickNow();
      await engine.waitForIdle();

      nowMs += 5 * 60_000;
      await engine.tickNow();
      await engine.waitForIdle();

      const pendingWatches = await watchService.watches();
      expect(pendingWatches.watches).toHaveLength(1);
      expect(pendingWatches.watches[0]!.dedupeKey).toBe(`schedule:${schedule.id}`);
      expect(pendingWatches.watches[0]!.coalescedCount).toBe(2);
      expect(parseScheduleDeliveryMessage(pendingWatches.watches[0]!.message!)?.runNumber).toBe(2);

      // Direct sends must NOT carry AUTOMATIC_THREAD_DELIVERY
      expect(directSends).toHaveLength(2);
      expect(AUTOMATIC_THREAD_DELIVERY in (directSends[0] as object)).toBe(false);

      // Thread finishes -> mailbox delivers once with merged updates note
      busy = false;
      watchService.nudge("t-busy");
      await new Promise((r) => setTimeout(r, 80));
      expect(deliveredMessages).toHaveLength(1);
      expect(deliveredMessages[0]!.message).toContain("merged 2 updates");
      expect(deliveredMessages[0]!.message).toContain("run=#2");
    } finally {
      watchService.close();
      engine.close();
      await store.close();
    }
  });

  it("stops an active schedule when its lowered maxRuns has already been reached", async () => {
    const store = await createStore();
    let nowMs = Date.parse("2026-06-15T10:00:00Z");
    const send = vi.fn(async ({ threadId }: ThreadSendInput): Promise<ThreadSendResult> => ({
      threadId,
      turnId: "turn-1",
      harnessId: "codex",
      status: "running",
      next: { read: "", wait: "" },
    }));
    const engine = new ScheduleEngine({
      store,
      now: () => nowMs,
      sendDirectThread: send,
      startNewThread: async () => {
        throw new Error("unused");
      },
      readThread: async ({ threadId }) => completedSnapshot(threadId, "turn-1"),
      postGroupMessage: async () => {
        throw new Error("unused");
      },
    });
    try {
      await engine.start();
      const { schedule } = await engine.create({
        name: "Three times",
        prompt: "check",
        trigger: { kind: "every", intervalMinutes: 5, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-lowered-cap" },
        maxRuns: 3,
      });
      const runNext = async () => {
        nowMs += 5 * 60_000;
        await engine.tickNow();
        await engine.waitForIdle();
      };
      await runNext();
      await runNext();
      expect(send).toHaveBeenCalledTimes(2);
      const response = await handleScheduleRequest(
        {
          jsonrpc: "2.0",
          id: 1,
          method: SCHEDULES_UPDATE_METHOD,
          params: { id: schedule.id, maxRuns: 2 },
        },
        engine,
      );
      await runNext();
      expect(send).toHaveBeenCalledTimes(2);
      expect(response).toMatchObject({
        result: {
          schedule: { status: "completed", enabled: false, completedRuns: 2, nextRunAt: null },
        },
      });
      expect((await engine.get({ id: schedule.id })).schedule).toMatchObject({
        status: "completed",
        enabled: false,
        completedRuns: 2,
        nextRunAt: null,
      });
    } finally {
      engine.close();
      await store.close();
    }
  });

  it.each(["resume", "update"] as const)(
    "grants maxRuns again when a schedule that used them up is re-enabled (%s)",
    async (method) => {
      const store = await createStore();
      let nowMs = Date.parse("2026-06-15T10:00:00Z");
      const engine = new ScheduleEngine({
        store,
        now: () => nowMs,
        pollTurnIntervalMs: 10,
        sendDirectThread: async ({ threadId }) => ({
          threadId,
          turnId: "turn-1",
          harnessId: "codex",
          status: "running",
          next: { read: "", wait: "" },
        }),
        startNewThread: async () => {
          throw new Error("unused");
        },
        readThread: async ({ threadId }) => completedSnapshot(threadId, "turn-1"),
        postGroupMessage: async () => {
          throw new Error("unused");
        },
      });
      try {
        await engine.start();
        const { schedule } = await engine.create({
          name: "Twice",
          prompt: "check",
          trigger: { kind: "every", intervalMinutes: 5, anchorAt: nowMs, timezone: "UTC" },
          target: { kind: "thread", threadId: "t-twice" },
          maxRuns: 2,
        });
        const runOnce = async () => {
          nowMs += 5 * 60_000;
          await engine.tickNow();
          await engine.waitForIdle();
          return (await engine.get({ id: schedule.id })).schedule;
        };
        await runOnce();
        expect(await runOnce()).toMatchObject({ status: "completed", completedRuns: 2 });

        if (method === "resume") await engine.resume({ id: schedule.id });
        else await engine.update({ id: schedule.id, enabled: true });

        expect(await runOnce()).toMatchObject({ status: "active", completedRuns: 1 });
        expect(await runOnce()).toMatchObject({ status: "completed", completedRuns: 2 });
      } finally {
        engine.close();
        await store.close();
      }
    },
  );

  it("handles new_thread reuse binding, target-gone auto-pause, resetBinding, and per_run fresh threads", async () => {
    const store = await createStore();
    let nowMs = Date.parse("2026-06-15T10:00:00Z");
    const startedInputs: DelegationStartInput[] = [];
    const sentToThreads: string[] = [];
    const deletedThreads = new Set<string>();
    let seq = 0;

    const engine = new ScheduleEngine({
      store,
      now: () => nowMs,
      pollTurnIntervalMs: 10,
      startNewThread: async (input): Promise<DelegationStartResult> => {
        startedInputs.push(input);
        seq += 1;
        const threadId = `created-thread-${seq}`;
        return {
          delegationId: `del-${seq}`,
          threadId,
          turnId: `turn-${seq}`,
          harnessId: (input.harnessId ?? "codex") as "codex",
          deepLink: `codex://threads/${threadId}`,
          status: "running",
          next: { read: "", wait: "" },
        };
      },
      sendDirectThread: async ({ threadId }): Promise<ThreadSendResult> => {
        if (deletedThreads.has(threadId)) {
          throw new DelegationControlError("THREAD_NOT_FOUND", "Thread was deleted");
        }
        sentToThreads.push(threadId);
        return {
          threadId,
          turnId: `reuse-turn-${sentToThreads.length}`,
          harnessId: "codex",
          status: "running",
          next: { read: "", wait: "" },
        };
      },
      readThread: async ({ threadId, watchTurnIds }) =>
        completedSnapshot(threadId, watchTurnIds?.[0] ?? "turn-1", "All good"),
      postGroupMessage: async () => {
        throw new Error("unused");
      },
    });

    try {
      await engine.start();
      const { schedule: reuse } = await engine.create({
        name: "Reusable monitor",
        prompt: "Check build",
        trigger: { kind: "every", intervalMinutes: 5, anchorAt: nowMs, timezone: "UTC" },
        target: {
          kind: "new_thread",
          sessionMode: "reuse",
          harnessId: "codex",
          permissionModeId: "workspace-write",
          cwd: "/tmp/repo",
        },
      });

      // Run #1 creates thread and binds boundThreadId (default showInSidebar: true)
      nowMs += 5 * 60_000;
      await engine.tickNow();
      await engine.waitForIdle();
      expect(startedInputs).toHaveLength(1);
      expect(startedInputs[0]!.showInSidebar).toBe(true);
      expect(startedInputs[0]!.permissionModeId).toBe("workspace-write");
      expect(startedInputs[0]!.scheduleRef?.scheduleId).toBe(reuse.id);

      const afterFirst = (await engine.get({ id: reuse.id })).schedule!;
      expect(afterFirst.target.kind === "new_thread" && afterFirst.target.boundThreadId).toBe(
        "created-thread-1",
      );
      // Inverted index finds schedule by boundThreadId
      const byBound = await engine.list({ targetThreadId: "created-thread-1" });
      expect(byBound.schedules.map((s) => s.id)).toEqual([reuse.id]);

      // Run #2 reuses boundThreadId without creating a new thread
      nowMs += 5 * 60_000;
      await engine.tickNow();
      await engine.waitForIdle();
      expect(startedInputs).toHaveLength(1);
      expect(sentToThreads).toEqual(["created-thread-1"]);

      // Delete bound thread -> Run #3 hits target_gone and auto-pauses
      deletedThreads.add("created-thread-1");
      nowMs += 5 * 60_000;
      await engine.tickNow();
      await engine.waitForIdle();
      const gone = (await engine.get({ id: reuse.id })).schedule!;
      expect(gone.status).toBe("auto_paused");
      expect(gone.lastRunStatus).toBe("skipped_target_gone");

      // resetBinding clears boundThreadId and reactivates schedule
      const { schedule: reset } = await engine.resetBinding({ id: reuse.id });
      expect(reset.status).toBe("active");
      expect(reset.target.kind === "new_thread" && reset.target.boundThreadId).toBeUndefined();

      // Next run creates a fresh thread and rebinds
      nowMs = reset.nextRunAt!;
      await engine.tickNow();
      await engine.waitForIdle();
      expect(startedInputs).toHaveLength(2);
      const rebound = (await engine.get({ id: reuse.id })).schedule!;
      expect(rebound.target.kind === "new_thread" && rebound.target.boundThreadId).toBe(
        "created-thread-2",
      );

      // per_run creates a new thread each time with default showInSidebar: false
      const { schedule: perRun } = await engine.create({
        name: "Per-run audit",
        prompt: "Audit",
        trigger: { kind: "every", intervalMinutes: 5, anchorAt: nowMs, timezone: "UTC" },
        target: {
          kind: "new_thread",
          sessionMode: "per_run",
          harnessId: "codex",
          cwd: "/tmp/repo",
        },
      });
      await engine.runNow({ id: perRun.id });
      await engine.waitForIdle();
      await engine.runNow({ id: perRun.id });
      await engine.waitForIdle();
      expect(startedInputs).toHaveLength(4);
      expect(startedInputs[2]!.showInSidebar).toBe(false);
      expect(startedInputs[3]!.showInSidebar).toBe(false);
      const perRunAfter = (await engine.get({ id: perRun.id })).schedule!;
      expect(
        perRunAfter.target.kind === "new_thread" && perRunAfter.target.boundThreadId,
      ).toBeUndefined();
    } finally {
      engine.close();
      await store.close();
    }
  });

  it("releases concurrency slots while a thread is waiting for human input", async () => {
    const store = await createStore();
    const nowMs = Date.parse("2026-06-15T10:00:00Z");
    const waitingThreads = new Set<string>(["t-wait"]);
    const startedThreads: string[] = [];

    const engine = new ScheduleEngine({
      store,
      now: () => nowMs,
      maxConcurrency: 1,
      pollTurnIntervalMs: 10,
      isThreadWaiting: (id) => waitingThreads.has(id),
      sendDirectThread: async ({ threadId }) => {
        startedThreads.push(threadId);
        return {
          threadId,
          turnId: `turn-${threadId}`,
          harnessId: "codex",
          status: "running",
          next: { read: "", wait: "" },
        };
      },
      startNewThread: async () => {
        throw new Error("unused");
      },
      readThread: async ({ threadId, watchTurnIds }) => {
        if (threadId === "t-wait" && waitingThreads.has("t-wait")) {
          return runningSnapshot(threadId, watchTurnIds?.[0] ?? "turn-t-wait");
        }
        return completedSnapshot(threadId, watchTurnIds?.[0] ?? "turn");
      },
      postGroupMessage: async () => {
        throw new Error("unused");
      },
    });
    try {
      await engine.start();
      const { schedule: s1 } = await engine.create({
        name: "Waiting one",
        prompt: "Ask approval",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-wait" },
      });
      const { schedule: s2 } = await engine.create({
        name: "Second one",
        prompt: "Quick task",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-fast" },
      });

      await engine.runNow({ id: s1.id });
      await vi.waitFor(() => {
        expect(engine.isScheduleOriginatedTurn("t-wait")).toBe(true);
        expect(engine.occupiedConcurrencySlots).toBe(0);
      });

      // runNow acknowledges the queued run, not its persisted completion.
      await engine.runNow({ id: s2.id });
      await vi.waitFor(async () => {
        expect((await engine.get({ id: s2.id })).schedule?.completedRuns).toBe(1);
      });
      expect(startedThreads).toEqual(["t-wait", "t-fast"]);
      expect(engine.isScheduleOriginatedTurn("t-wait")).toBe(true);

      waitingThreads.delete("t-wait");
      await engine.waitForIdle();
      expect(engine.isScheduleOriginatedTurn("t-wait")).toBe(false);
    } finally {
      engine.close();
      await engine.waitForIdle();
      await store.close();
    }
  });

  it("delivers scheduled group messages clearing relayPaused, routing members/all/room_default, and tagging context XML", async () => {
    const store = await createStore();
    const wakes: Array<{ threadId: string; context: string }> = [];
    const roomId = randomUUID();
    const m1Id = randomUUID();
    const m2Id = randomUUID();
    const ghostMemberId = randomUUID();
    const m1Thread = hostThreadIdSchema.parse(`member-1-${randomUUID()}`);
    const m2Thread = hostThreadIdSchema.parse(`member-2-${randomUUID()}`);

    const room: GroupRoom = {
      roomId,
      title: "Ops Room",
      defaultCwd: "/tmp/ops",
      pinned: false,
      unmentionedPolicy: "none",
      unmentionedMemberId: m1Id,
      allowAgentMentions: true,
      maxAgentHops: 5,
      relayPaused: true,
      humanEpoch: 3,
      lastSeq: 0,
      rosterVersion: 1,
      memoryVersion: 0,
      members: [
        {
          memberId: m1Id,
          displayName: "Alice",
          handle: "alice",
          harnessId: "codex",
          threadId: m1Thread,
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 0,
          lastMemoryVersion: 0,
          createdAt: "2026-06-15T00:00:00.000Z",
        },
        {
          memberId: m2Id,
          displayName: "Bob",
          handle: "bob",
          harnessId: "codex",
          threadId: m2Thread,
          status: "active",
          joinedAtSeq: 0,
          lastDeliveredSeq: 0,
          lastRosterVersion: 0,
          lastMemoryVersion: 0,
          createdAt: "2026-06-15T00:00:00.000Z",
        },
      ],
      createdAt: "2026-06-15T00:00:00.000Z",
      updatedAt: "2026-06-15T00:00:00.000Z",
    };
    await store.saveGroupRoom(room);

    const groups = new GroupRoomHost({
      store,
      getRole: async () => null,
      getThread: async (id) => ({
        threadId: id,
        harnessId: "codex",
        cwd: "/tmp/ops",
        title: "Member",
      }),
      createThread: async () => {
        throw new Error("unused");
      },
      startTurn: async (threadId, context, claimWake) => {
        if (!claimWake()) return null;
        wakes.push({ threadId, context });
        return `turn-${wakes.length}`;
      },
      activeTurn: () => null,
      changed: () => undefined,
    });

    const nowMs = Date.parse("2026-06-15T10:00:00Z");
    const changedEvents: (string | undefined)[] = [];
    const engine = new ScheduleEngine({
      store,
      now: () => nowMs,
      sendDirectThread: async () => {
        throw new Error("unused");
      },
      startNewThread: async () => {
        throw new Error("unused");
      },
      readThread: async () => {
        throw new Error("unused");
      },
      postGroupMessage: (input) => groups.postScheduledMessage(input),
      changed: (id) => changedEvents.push(id),
    });

    try {
      await engine.start();

      // 1. room_default (wakes unmentionedMemberId = m1) & clears relayPaused + bumps humanEpoch
      const { schedule: sDefault } = await engine.create({
        name: "Standup",
        prompt: "Share status",
        trigger: { kind: "daily", hour: 9, minute: 0, timezone: "UTC" },
        target: { kind: "group", roomId, mentionMode: "room_default" },
      });
      await engine.runNow({ id: sDefault.id });
      await engine.waitForIdle();

      const afterDefault = (await store.getGroupRoom(roomId))!;
      expect(afterDefault.relayPaused).toBe(false);
      expect(afterDefault.humanEpoch).toBe(4);
      const msgs1 = (await store.readGroupMessages(roomId)).messages;
      expect(msgs1).toHaveLength(1);
      expect(msgs1[0]!.senderType).toBe("user");
      expect(msgs1[0]!.schedule).toMatchObject({
        id: sDefault.id,
        name: "Standup",
        runNumber: 1,
      });

      // Verify live GroupRoomHost wake AND direct packGroupContextWithImages emit scheduled="true" and schedule_name="..."
      expect(wakes).toHaveLength(1);
      expect(wakes[0]!.threadId).toBe(m1Thread);
      expect(wakes[0]!.context).toContain('scheduled="true"');
      expect(wakes[0]!.context).toContain('schedule_name="Standup"');
      const packed = packGroupContextWithImages(
        afterDefault,
        { ...afterDefault.members[0]!, lastDeliveredSeq: 0 },
        msgs1,
      );
      expect(packed.context).toContain('scheduled="true"');
      expect(packed.context).toContain('schedule_name="Standup"');
      const parsedCtx = parseGroupContextMessage(packed.context);
      expect(parsedCtx?.messages[0]?.scheduled).toBe(true);
      expect(parsedCtx?.messages[0]?.scheduleName).toBe("Standup");

      // 2. mentionMode: "members" targets m2 with structured mention link
      const { schedule: sMembers } = await engine.create({
        name: "Bob Check",
        prompt: "Check alerts",
        trigger: { kind: "daily", hour: 10, minute: 0, timezone: "UTC" },
        target: { kind: "group", roomId, mentionMode: "members", targetMemberIds: [m2Id] },
      });
      await engine.runNow({ id: sMembers.id });
      await engine.waitForIdle();
      const msgs2 = (await store.readGroupMessages(roomId)).messages;
      expect(msgs2[1]!.mentionedMemberIds).toEqual([m2Id]);
      expect(msgs2[1]!.content).toContain(`group-member://${m2Id}`);

      // 3. mentionMode: "all" sets mentionAll: true
      const { schedule: sAll } = await engine.create({
        name: "All Hands",
        prompt: "Sync",
        trigger: { kind: "daily", hour: 11, minute: 0, timezone: "UTC" },
        target: { kind: "group", roomId, mentionMode: "all" },
      });
      await engine.runNow({ id: sAll.id });
      await engine.waitForIdle();
      const msgs3 = (await store.readGroupMessages(roomId)).messages;
      expect(msgs3[2]!.mentionAll).toBe(true);

      // 4. mentionMode: "members" with no valid active members -> target_gone + auto_paused
      const { schedule: sGone } = await engine.create({
        name: "Missing Member",
        prompt: "Ping ghost",
        trigger: { kind: "daily", hour: 12, minute: 0, timezone: "UTC" },
        target: { kind: "group", roomId, mentionMode: "members", targetMemberIds: [ghostMemberId] },
      });
      await engine.runNow({ id: sGone.id });
      await engine.waitForIdle();
      const goneSchedule = (await engine.get({ id: sGone.id })).schedule!;
      expect(goneSchedule.status).toBe("auto_paused");
      expect(goneSchedule.lastRunStatus).toBe("skipped_target_gone");

      // 5. RPC layer smoke test via handleScheduleRequest
      const rpcCreate = await handleScheduleRequest(
        {
          id: 1,
          method: SCHEDULES_CREATE_METHOD,
          params: {
            name: "Via RPC",
            prompt: "Hello RPC",
            trigger: { kind: "every", intervalMinutes: 5, timezone: "UTC" },
            target: { kind: "group", roomId, mentionMode: "all" },
          },
        },
        engine,
      );
      expect("result" in rpcCreate).toBe(true);
      const createdId = (rpcCreate as { result: { schedule: { id: string } } }).result.schedule.id;

      const rpcList = await handleScheduleRequest(
        { id: 2, method: SCHEDULES_LIST_METHOD, params: { roomId } },
        engine,
      );
      expect((rpcList as { result: { schedules: unknown[] } }).result.schedules).toHaveLength(5);

      const rpcPause = await handleScheduleRequest(
        { id: 3, method: SCHEDULES_PAUSE_METHOD, params: { id: createdId } },
        engine,
      );
      expect(
        (rpcPause as { result: { schedule: { status: string } } }).result.schedule.status,
      ).toBe("paused");

      const rpcResume = await handleScheduleRequest(
        { id: 4, method: SCHEDULES_RESUME_METHOD, params: { id: createdId } },
        engine,
      );
      expect(
        (rpcResume as { result: { schedule: { status: string } } }).result.schedule.status,
      ).toBe("active");

      const rpcRunNow = await handleScheduleRequest(
        { id: 5, method: SCHEDULES_RUN_NOW_METHOD, params: { id: createdId } },
        engine,
      );
      expect((rpcRunNow as { result: { status: string } }).result.status).toBe("queued");
      await engine.waitForIdle();

      const rpcRuns = await handleScheduleRequest(
        { id: 6, method: SCHEDULES_RUNS_LIST_METHOD, params: { scheduleId: createdId } },
        engine,
      );
      expect((rpcRuns as { result: { runs: unknown[] } }).result.runs).toHaveLength(1);

      const rpcResetErr = await handleScheduleRequest(
        { id: 7, method: SCHEDULES_RESET_BINDING_METHOD, params: { id: createdId } },
        engine,
      );
      expect("error" in rpcResetErr).toBe(true);
      expect(changedEvents.length).toBeGreaterThan(0);
    } finally {
      engine.close();
      groups.close();
      await store.close();
    }
  });

  it("validates new_thread cwd at create/update time and maps official permission presets", async () => {
    const store = await createStore();
    const validDir = await mkdtemp(path.join(os.tmpdir(), "codexhost-schedule-cwd-"));
    tempDirs.push(validDir);
    const filePath = path.join(validDir, "not-a-dir.txt");
    await writeFile(filePath, "hello", "utf8");
    const missingDir = path.join(validDir, "does-not-exist");

    const engine = new ScheduleEngine({
      store,
      now: () => Date.parse("2026-06-15T10:00:00Z"),
      validateCwd: validateScheduleWorkingDirectory,
      sendDirectThread: async () => {
        throw new Error("unused");
      },
      startNewThread: async () => {
        throw new Error("unused");
      },
      readThread: async () => {
        throw new Error("unused");
      },
      postGroupMessage: async () => {
        throw new Error("unused");
      },
    });
    try {
      await engine.start();

      // Missing directory rejected on create
      await expect(
        engine.create({
          name: "Bad Cwd",
          prompt: "hello",
          trigger: { kind: "every", intervalMinutes: 10, timezone: "UTC" },
          target: { kind: "new_thread", sessionMode: "reuse", harnessId: "codex", cwd: missingDir },
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      // Regular file rejected on create
      await expect(
        engine.create({
          name: "File Cwd",
          prompt: "hello",
          trigger: { kind: "every", intervalMinutes: 10, timezone: "UTC" },
          target: { kind: "new_thread", sessionMode: "reuse", harnessId: "codex", cwd: filePath },
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      // Existing directory accepted on create
      const { schedule } = await engine.create({
        name: "Valid Cwd",
        prompt: "hello",
        trigger: { kind: "every", intervalMinutes: 10, timezone: "UTC" },
        target: { kind: "new_thread", sessionMode: "reuse", harnessId: "codex", cwd: validDir },
      });
      expect(schedule.target.kind).toBe("new_thread");

      // Invalid directory rejected on update
      await expect(
        engine.update({
          id: schedule.id,
          target: { kind: "new_thread", sessionMode: "reuse", harnessId: "codex", cwd: missingDir },
        }),
      ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      // Verify official permission preset mapping (including :danger-full-access and :codexhost-approve-for-me)
      expect(officialDelegationPermissionSettings(undefined)).toEqual({
        approvalPolicy: "never",
        sandbox: "danger-full-access",
      });
      expect(officialDelegationPermissionSettings(":workspace")).toEqual({
        permissions: ":workspace",
      });
      expect(officialDelegationPermissionSettings(":danger-full-access")).toEqual({
        permissions: ":danger-full-access",
        approvalPolicy: "never",
      });
      expect(
        officialDelegationPermissionSettings(":danger-full-access", { allowNeverApproval: false }),
      ).toEqual({
        permissions: ":danger-full-access",
      });
      expect(officialDelegationPermissionSettings(":codexhost-approve-for-me")).toMatchObject({
        permissions: ":workspace",
        approvalPolicy: "on-request",
      });

      const allowedStartCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      await startOfficialDelegationThread(
        async (method, params) => {
          allowedStartCalls.push({ method, params });
          if (method === "configRequirements/read") {
            return {
              result: { requirements: { allowedApprovalPolicies: ["on-request", "never"] } },
            };
          }
          return { result: { thread: { id: "t-allow" } } };
        },
        { cwd: validDir, ephemeral: false },
        ":danger-full-access",
      );
      expect(allowedStartCalls).toEqual([
        { method: "configRequirements/read", params: {} },
        {
          method: "thread/start",
          params: {
            cwd: validDir,
            ephemeral: false,
            permissions: ":danger-full-access",
            approvalPolicy: "never",
          },
        },
      ]);

      const blockedStartCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      await startOfficialDelegationThread(
        async (method, params) => {
          blockedStartCalls.push({ method, params });
          if (method === "configRequirements/read") {
            return { result: { requirements: { allowedApprovalPolicies: ["on-request"] } } };
          }
          return { result: { thread: { id: "t-block" } } };
        },
        { cwd: validDir, ephemeral: false },
        ":danger-full-access",
      );
      expect(blockedStartCalls).toEqual([
        { method: "configRequirements/read", params: {} },
        {
          method: "thread/start",
          params: {
            cwd: validDir,
            ephemeral: false,
            permissions: ":danger-full-access",
          },
        },
      ]);

      const retryStartCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
      await startOfficialDelegationThread(
        async (method, params) => {
          retryStartCalls.push({ method, params });
          if (method === "configRequirements/read") return { result: { requirements: null } };
          if (params.approvalPolicy === "never") {
            return { error: { code: -32602, message: "approvalPolicy never is not allowed" } };
          }
          return { result: { thread: { id: "t-retry" } } };
        },
        { cwd: validDir, ephemeral: false },
        ":danger-full-access",
      );
      expect(retryStartCalls).toEqual([
        { method: "configRequirements/read", params: {} },
        {
          method: "thread/start",
          params: {
            cwd: validDir,
            ephemeral: false,
            permissions: ":danger-full-access",
            approvalPolicy: "never",
          },
        },
        {
          method: "thread/start",
          params: {
            cwd: validDir,
            ephemeral: false,
            permissions: ":danger-full-access",
          },
        },
      ]);
    } finally {
      engine.close();
      await store.close();
    }
  });

  it("finalizes one-shot schedules on busy skip/failure, isolates historical turn results, and keeps mailbox direct delivery private", async () => {
    const store = await createStore();
    let nowMs = Date.parse("2026-06-15T10:00:00Z");
    const deliveredInputs: ThreadSendInput[] = [];
    let busy = true;
    const watchService = new DelegationWatchService(
      {
        send: async (input) => {
          if (busy) throw new DelegationControlError("THREAD_BUSY", "busy");
          deliveredInputs.push(input);
          return {
            threadId: input.threadId,
            turnId: "mailbox-turn-1",
            harnessId: "codex",
            status: "running",
            next: { read: "", wait: "" },
          };
        },
        read: async ({ threadId }) => completedSnapshot(threadId, "prev-turn", "done"),
      },
      { pollIntervalMs: 10 },
    );
    const engine = new ScheduleEngine({
      store,
      now: () => nowMs,
      pollTurnIntervalMs: 10,
      sendDirectThread: async () => {
        if (busy) throw new DelegationControlError("THREAD_BUSY", "busy");
        return {
          threadId: "t-hist",
          turnId: "turn-a",
          harnessId: "codex",
          status: "running",
          next: { read: "", wait: "" },
        };
      },
      mailDirectThread: (input) => watchService.mail(input),
      startNewThread: async () => {
        throw new Error("unused");
      },
      readThread: async ({ threadId }) => ({
        threadId,
        harnessId: "codex",
        status: "completed",
        // Latest turn moved on to turn-b with [[NO_REPLY]], while historical turn-a had real output.
        turn: { turnId: "turn-b", status: "completed" },
        progress: [],
        result: { availability: "available", text: "[[NO_REPLY]]" },
        matchedTurns: [{ turnId: "turn-a", status: "completed", text: "Turn A summary" }],
      }),
      postGroupMessage: async () => {
        throw new Error("unused");
      },
    });
    try {
      await engine.start();

      // 1. One-shot schedule with busyPolicy: "skip" finalizes to completed instead of staying active with nextRunAt=null
      const { schedule: onceSkip } = await engine.create({
        name: "Once Skip",
        prompt: "ping",
        trigger: { kind: "once", runAt: nowMs + 60_000, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-busy" },
        busyPolicy: "skip",
      });
      nowMs += 60_000;
      await engine.tickNow();
      await engine.waitForIdle();
      const settledOnce = (await engine.get({ id: onceSkip.id })).schedule!;
      expect(settledOnce.status).toBe("completed");
      expect(settledOnce.enabled).toBe(false);
      expect(settledOnce.lastRunStatus).toBe("skipped_busy");

      // 2. Queued mailbox schedule delivery omits AUTOMATIC_THREAD_DELIVERY and marks scheduleOriginated
      await engine.create({
        name: "Private Mail",
        prompt: "secret report",
        trigger: { kind: "once", runAt: nowMs + 60_000, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-private" },
        busyPolicy: "queue",
      });
      nowMs += 60_000;
      await engine.tickNow();
      await engine.waitForIdle();
      busy = false;
      watchService.nudge("t-private");
      await vi.waitFor(() => expect(deliveredInputs).toHaveLength(1));
      expect(deliveredInputs[0]![AUTOMATIC_THREAD_DELIVERY]).toBeUndefined();
      expect(watchService.isScheduleOriginatedTurn("t-private")).toBe(true);
      watchService.noteThreadTurnCompleted("t-private", "mailbox-turn-1");
      expect(watchService.isScheduleOriginatedTurn("t-private")).toBe(false);

      // 3. Historical turn-a reads matchedTurns text instead of newer turn-b's [[NO_REPLY]]
      const { schedule: hist } = await engine.create({
        name: "Hist Result",
        prompt: "check",
        trigger: { kind: "once", runAt: nowMs + 60_000, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-hist" },
        silentNoReply: true,
      });
      nowMs += 60_000;
      await engine.tickNow();
      await engine.waitForIdle();
      const histRuns = (await engine.listRuns({ scheduleId: hist.id })).runs;
      expect(histRuns[0]?.status).toBe("completed");
      expect(histRuns[0]?.summary).toBe("Turn A summary");
    } finally {
      watchService.close();
      engine.close();
      await store.close();
    }
  });

  it("does not write orphan runs or resurrect a schedule deleted while a run is in flight", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-schedule-delete-race-"));
    tempDirs.push(dir);
    const store = new MappingStore({ directory: dir });
    await store.initialize();
    const nowMs = Date.parse("2026-06-15T10:00:00Z");

    const started = {
      complete: Promise.withResolvers<void>(),
      skip: Promise.withResolvers<void>(),
      fail: Promise.withResolvers<void>(),
    };
    const release = {
      complete: Promise.withResolvers<void>(),
      skip: Promise.withResolvers<void>(),
      fail: Promise.withResolvers<void>(),
    };
    const saveStarted = Promise.withResolvers<void>();
    const saveRelease = Promise.withResolvers<void>();
    let interceptSaveId: string | undefined;

    const wrappedStore = {
      listSchedules: () => store.listSchedules(),
      getSchedule: (id: string) => store.getSchedule(id),
      saveSchedule: async (record: Parameters<typeof store.saveSchedule>[0]) => {
        if (record.id === interceptSaveId) {
          interceptSaveId = undefined;
          saveStarted.resolve();
          await saveRelease.promise;
        }
        return store.saveSchedule(record);
      },
      deleteSchedule: (id: string) => store.deleteSchedule(id),
      listScheduleRuns: (id: string, opts?: Parameters<typeof store.listScheduleRuns>[1]) =>
        store.listScheduleRuns(id, opts),
      appendScheduleRun: (run: Parameters<typeof store.appendScheduleRun>[0]) =>
        store.appendScheduleRun(run),
      updateScheduleRun: (run: Parameters<typeof store.updateScheduleRun>[0]) =>
        store.updateScheduleRun(run),
      appendOrCoalesceSkipScheduleRun: (
        run: Parameters<typeof store.appendOrCoalesceSkipScheduleRun>[0],
        opts?: Parameters<typeof store.appendOrCoalesceSkipScheduleRun>[1],
      ) => store.appendOrCoalesceSkipScheduleRun(run, opts),
      markRunningScheduleRunsInterrupted: (ms: number, reason?: string) =>
        store.markRunningScheduleRunsInterrupted(ms, reason),
    };

    const engine = new ScheduleEngine({
      store: wrappedStore,
      now: () => nowMs,
      pollTurnIntervalMs: 10,
      sendDirectThread: async ({ threadId }) => {
        if (threadId === "t-complete") {
          started.complete.resolve();
          await release.complete.promise;
          return {
            threadId,
            turnId: "turn-complete",
            harnessId: "codex",
            status: "running",
            next: { read: "", wait: "" },
          };
        }
        started.skip.resolve();
        await release.skip.promise;
        throw new DelegationControlError("THREAD_BUSY", "busy");
      },
      startNewThread: async () => {
        throw new Error("unused");
      },
      readThread: async ({ threadId }) => completedSnapshot(threadId, "turn-complete"),
      postGroupMessage: async () => {
        started.fail.resolve();
        await release.fail.promise;
        throw new Error("group delivery failed");
      },
    });
    const assertGone = async (scheduleId: string) => {
      expect((await engine.get({ id: scheduleId })).schedule).toBeNull();
      expect(await store.getSchedule(scheduleId)).toBeNull();
      expect(await store.listScheduleRuns(scheduleId)).toEqual([]);
      await expect(stat(path.join(dir, "schedules", `${scheduleId}.json`))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        stat(path.join(dir, "schedules", `${scheduleId}.runs.jsonl`)),
      ).rejects.toMatchObject({ code: "ENOENT" });
    };

    try {
      await engine.start();
      const { schedule: sComplete } = await engine.create({
        name: "Complete Race",
        prompt: "ping",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-complete" },
      });
      const { schedule: sSkip } = await engine.create({
        name: "Skip Race",
        prompt: "ping",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-skip" },
        busyPolicy: "skip",
      });
      const { schedule: sFail } = await engine.create({
        name: "Fail Race",
        prompt: "ping",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "group", roomId: randomUUID(), mentionMode: "room_default" },
      });
      const { schedule: sRunNow } = await engine.create({
        name: "RunNow Save Race",
        prompt: "ping",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-complete" },
      });

      await engine.runNow({ id: sComplete.id });
      await engine.runNow({ id: sSkip.id });
      await engine.runNow({ id: sFail.id });
      await Promise.all([started.complete.promise, started.skip.promise, started.fail.promise]);

      await engine.delete({ id: sComplete.id });
      await engine.delete({ id: sSkip.id });
      await engine.delete({ id: sFail.id });

      release.complete.resolve();
      release.skip.resolve();
      release.fail.resolve();
      await engine.waitForIdle();

      await assertGone(sComplete.id);
      await assertGone(sSkip.id);
      await assertGone(sFail.id);

      // Delete racing with runNow's in-flight saveSchedule must not resurrect or append orphan runs.
      interceptSaveId = sRunNow.id;
      const runNowPromise = engine.runNow({ id: sRunNow.id });
      await saveStarted.promise;
      const deletePromise = engine.delete({ id: sRunNow.id });
      saveRelease.resolve();
      await expect(runNowPromise).rejects.toMatchObject({ code: "THREAD_NOT_FOUND" });
      await deletePromise;
      await engine.waitForIdle();
      await assertGone(sRunNow.id);
    } finally {
      engine.close();
      await store.close();
    }
  });

  it("keeps tracking started turn ownership after delete, keeps pause consistent when delete fails, and skips mailbox fallback for deleted schedules", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-schedule-cr2998-"));
    tempDirs.push(dir);
    const store = new MappingStore({ directory: dir });
    await store.initialize();
    const nowMs = Date.parse("2026-06-15T10:00:00Z");

    const turnStarted = Promise.withResolvers<void>();
    let turnCompleted = false;
    const newThreadStarted = Promise.withResolvers<void>();
    const newThreadRelease = Promise.withResolvers<void>();
    let newThreadTurnCompleted = false;
    const busySendStarted = Promise.withResolvers<void>();
    const busySendRelease = Promise.withResolvers<void>();
    const pauseSaveStarted = Promise.withResolvers<void>();
    const pauseSaveRelease = Promise.withResolvers<void>();
    let interceptPauseId: string | undefined;
    let failDeleteId: string | undefined;
    const mailDirectThread = vi.fn(async () => ({
      delivery: "mailbox" as const,
      mailboxId: "mb-1",
      coalesced: false,
    }));

    const wrappedStore = {
      listSchedules: () => store.listSchedules(),
      getSchedule: (id: string) => store.getSchedule(id),
      saveSchedule: async (record: Parameters<typeof store.saveSchedule>[0]) => {
        if (record.id === interceptPauseId && record.status === "paused") {
          interceptPauseId = undefined;
          pauseSaveStarted.resolve();
          await pauseSaveRelease.promise;
        }
        return store.saveSchedule(record);
      },
      deleteSchedule: async (id: string) => {
        if (id === failDeleteId) {
          failDeleteId = undefined;
          throw new Error("disk unlink failed");
        }
        return store.deleteSchedule(id);
      },
      listScheduleRuns: (id: string, opts?: Parameters<typeof store.listScheduleRuns>[1]) =>
        store.listScheduleRuns(id, opts),
      appendScheduleRun: (run: Parameters<typeof store.appendScheduleRun>[0]) =>
        store.appendScheduleRun(run),
      updateScheduleRun: (run: Parameters<typeof store.updateScheduleRun>[0]) =>
        store.updateScheduleRun(run),
      appendOrCoalesceSkipScheduleRun: (
        run: Parameters<typeof store.appendOrCoalesceSkipScheduleRun>[0],
        opts?: Parameters<typeof store.appendOrCoalesceSkipScheduleRun>[1],
      ) => store.appendOrCoalesceSkipScheduleRun(run, opts),
      markRunningScheduleRunsInterrupted: (ms: number, reason?: string) =>
        store.markRunningScheduleRunsInterrupted(ms, reason),
    };

    const engine = new ScheduleEngine({
      store: wrappedStore,
      now: () => nowMs,
      pollTurnIntervalMs: 10,
      sendDirectThread: async ({ threadId }) => {
        if (threadId === "t-busy-del") {
          busySendStarted.resolve();
          await busySendRelease.promise;
          throw new DelegationControlError("THREAD_BUSY", "busy");
        }
        return {
          threadId,
          turnId: "turn-owned",
          harnessId: "codex",
          status: "running",
          next: { read: "", wait: "" },
        };
      },
      mailDirectThread,
      startNewThread: async () => {
        newThreadStarted.resolve();
        await newThreadRelease.promise;
        return {
          threadId: "t-new-owned",
          turnId: "turn-new-owned",
          harnessId: "codex",
          status: "running",
          next: { read: "", wait: "" },
        };
      },
      readThread: async ({ threadId }) => {
        if (threadId === "t-new-owned") {
          return newThreadTurnCompleted
            ? completedSnapshot(threadId, "turn-new-owned")
            : runningSnapshot(threadId, "turn-new-owned");
        }
        turnStarted.resolve();
        return turnCompleted
          ? completedSnapshot(threadId, "turn-owned")
          : runningSnapshot(threadId, "turn-owned");
      },
      postGroupMessage: async () => {
        throw new Error("unused");
      },
    });
    const assertGone = async (scheduleId: string) => {
      expect((await engine.get({ id: scheduleId })).schedule).toBeNull();
      expect(await store.getSchedule(scheduleId)).toBeNull();
      expect(await store.listScheduleRuns(scheduleId)).toEqual([]);
      await expect(stat(path.join(dir, "schedules", `${scheduleId}.json`))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        stat(path.join(dir, "schedules", `${scheduleId}.runs.jsonl`)),
      ).rejects.toMatchObject({ code: "ENOENT" });
    };

    try {
      await engine.start();

      // 1a. Direct thread: deleting mid-turn must keep ownership until the turn finishes.
      const { schedule: sOwned } = await engine.create({
        name: "Owned Turn",
        prompt: "ping",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-owned" },
      });
      await engine.runNow({ id: sOwned.id });
      await turnStarted.promise;
      expect(engine.isScheduleOriginatedTurn("t-owned")).toBe(true);
      await engine.delete({ id: sOwned.id });
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(engine.isScheduleOriginatedTurn("t-owned")).toBe(true);
      turnCompleted = true;
      await vi.waitFor(() => expect(engine.isScheduleOriginatedTurn("t-owned")).toBe(false));
      await engine.waitForIdle();
      await assertGone(sOwned.id);

      // 1b. New thread: deleting during startNewThread must still track the started turn to completion.
      const { schedule: sNewOwned } = await engine.create({
        name: "New Owned Turn",
        prompt: "ping",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "new_thread", sessionMode: "per_run", harnessId: "codex", cwd: dir },
      });
      await engine.runNow({ id: sNewOwned.id });
      await newThreadStarted.promise;
      await engine.delete({ id: sNewOwned.id });
      newThreadRelease.resolve();
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(engine.isScheduleOriginatedTurn("t-new-owned")).toBe(true);
      newThreadTurnCompleted = true;
      await vi.waitFor(() => expect(engine.isScheduleOriginatedTurn("t-new-owned")).toBe(false));
      await engine.waitForIdle();
      await assertGone(sNewOwned.id);

      // 2. Concurrent pause + failing delete keeps in-memory state aligned with persisted paused state.
      const { schedule: sPause } = await engine.create({
        name: "Pause vs Failing Delete",
        prompt: "ping",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-pause" },
      });
      interceptPauseId = sPause.id;
      failDeleteId = sPause.id;
      const pausePromise = engine.pause({ id: sPause.id });
      await pauseSaveStarted.promise;
      const deletePromise = engine.delete({ id: sPause.id });
      pauseSaveRelease.resolve();
      const pauseResult = await pausePromise;
      expect(pauseResult.schedule.status).toBe("paused");
      await expect(deletePromise).rejects.toThrow("disk unlink failed");
      expect((await engine.get({ id: sPause.id })).schedule?.status).toBe("paused");
      expect((await engine.get({ id: sPause.id })).schedule?.enabled).toBe(false);
      expect((await store.getSchedule(sPause.id))?.status).toBe("paused");

      // 3. THREAD_BUSY after delete must not fall back to mailDirectThread or write orphan runs.
      const { schedule: sBusy } = await engine.create({
        name: "Busy Delete",
        prompt: "ping",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-busy-del" },
        busyPolicy: "queue",
      });
      await engine.runNow({ id: sBusy.id });
      await busySendStarted.promise;
      await engine.delete({ id: sBusy.id });
      busySendRelease.resolve();
      await engine.waitForIdle();
      expect(mailDirectThread).not.toHaveBeenCalled();
      await assertGone(sBusy.id);
    } finally {
      engine.close();
      await store.close();
    }
  });

  it("restores once terminal state after failed delete and keeps turn ownership when initial running write throws", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-schedule-cr2998-r2-"));
    tempDirs.push(dir);
    const store = new MappingStore({ directory: dir });
    await store.initialize();
    let nowMs = Date.parse("2026-06-15T10:00:00Z");

    const onceTurnStarted = Promise.withResolvers<void>();
    const onceReadCompleted = Promise.withResolvers<void>();
    let onceTurnCompleted = false;
    const deleteStarted = Promise.withResolvers<void>();
    const deleteRelease = Promise.withResolvers<void>();
    let failDeleteId: string | undefined;

    const errTurnStarted = Promise.withResolvers<void>();
    let errTurnCompleted = false;
    let failRunningWriteId: string | undefined;
    const diagnose = vi.fn();

    const wrappedStore = {
      listSchedules: () => store.listSchedules(),
      getSchedule: (id: string) => store.getSchedule(id),
      saveSchedule: (record: Parameters<typeof store.saveSchedule>[0]) =>
        store.saveSchedule(record),
      deleteSchedule: async (id: string) => {
        if (id === failDeleteId) {
          failDeleteId = undefined;
          deleteStarted.resolve();
          await deleteRelease.promise;
          throw new Error("disk unlink failed");
        }
        return store.deleteSchedule(id);
      },
      listScheduleRuns: (id: string, opts?: Parameters<typeof store.listScheduleRuns>[1]) =>
        store.listScheduleRuns(id, opts),
      appendScheduleRun: (run: Parameters<typeof store.appendScheduleRun>[0]) =>
        store.appendScheduleRun(run),
      updateScheduleRun: async (run: Parameters<typeof store.updateScheduleRun>[0]) => {
        if (run.scheduleId === failRunningWriteId && run.status === "running") {
          failRunningWriteId = undefined;
          throw new Error("running write failed");
        }
        return store.updateScheduleRun(run);
      },
      appendOrCoalesceSkipScheduleRun: (
        run: Parameters<typeof store.appendOrCoalesceSkipScheduleRun>[0],
        opts?: Parameters<typeof store.appendOrCoalesceSkipScheduleRun>[1],
      ) => store.appendOrCoalesceSkipScheduleRun(run, opts),
      markRunningScheduleRunsInterrupted: (ms: number, reason?: string) =>
        store.markRunningScheduleRunsInterrupted(ms, reason),
    };

    const engine = new ScheduleEngine({
      store: wrappedStore,
      now: () => nowMs,
      pollTurnIntervalMs: 10,
      diagnose,
      sendDirectThread: async ({ threadId }) => ({
        threadId,
        turnId: threadId === "t-once-fail" ? "turn-once-fail" : "turn-running-err",
        harnessId: "codex",
        status: "running",
        next: { read: "", wait: "" },
      }),
      startNewThread: async () => {
        throw new Error("unused");
      },
      readThread: async ({ threadId }) => {
        if (threadId === "t-once-fail") {
          onceTurnStarted.resolve();
          if (onceTurnCompleted) {
            onceReadCompleted.resolve();
            return completedSnapshot(threadId, "turn-once-fail");
          }
          return runningSnapshot(threadId, "turn-once-fail");
        }
        errTurnStarted.resolve();
        return errTurnCompleted
          ? completedSnapshot(threadId, "turn-running-err")
          : runningSnapshot(threadId, "turn-running-err");
      },
      postGroupMessage: async () => {
        throw new Error("unused");
      },
    });

    try {
      await engine.start();

      // 1. Once schedule completes while deleteSchedule is pending, then deleteSchedule fails.
      const { schedule: sOnce } = await engine.create({
        name: "Once Failed Delete",
        prompt: "ping",
        trigger: { kind: "once", runAt: nowMs + 60_000, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-once-fail" },
      });
      nowMs += 60_000;
      await engine.tickNow();
      await onceTurnStarted.promise;

      failDeleteId = sOnce.id;
      const deletePromise = engine.delete({ id: sOnce.id });
      await deleteStarted.promise;
      onceTurnCompleted = true;
      await onceReadCompleted.promise;
      await new Promise((resolve) => setTimeout(resolve, 40));
      deleteRelease.resolve();

      await expect(deletePromise).rejects.toThrow("disk unlink failed");
      await engine.waitForIdle();

      const recovered = (await engine.get({ id: sOnce.id })).schedule!;
      expect(recovered.status).toBe("completed");
      expect(recovered.enabled).toBe(false);
      expect(recovered.nextRunAt).toBeNull();
      expect(recovered.completedRuns).toBe(1);
      expect(recovered.lastRunStatus).toBe("completed");
      expect((await store.getSchedule(sOnce.id))?.status).toBe("completed");
      expect((await store.listScheduleRuns(sOnce.id))[0]?.status).toBe("completed");

      // 2. Initial running updateScheduleRun error is diagnosed without dropping turn ownership.
      const { schedule: sErr } = await engine.create({
        name: "Running Write Error",
        prompt: "ping",
        trigger: { kind: "every", intervalMinutes: 10, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-running-err" },
      });
      failRunningWriteId = sErr.id;
      await engine.runNow({ id: sErr.id });
      await errTurnStarted.promise;
      await vi.waitFor(() => expect(diagnose).toHaveBeenCalledTimes(1));
      expect(diagnose.mock.calls[0]?.[0]).toBeInstanceOf(Error);
      expect((diagnose.mock.calls[0]?.[0] as Error).message).toBe("running write failed");
      expect(engine.isScheduleOriginatedTurn("t-running-err")).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 40));
      expect(engine.isScheduleOriginatedTurn("t-running-err")).toBe(true);

      errTurnCompleted = true;
      await vi.waitFor(() => expect(engine.isScheduleOriginatedTurn("t-running-err")).toBe(false));
      await engine.waitForIdle();
      const finishedErr = (await engine.get({ id: sErr.id })).schedule!;
      expect(finishedErr.completedRuns).toBe(1);
      expect(finishedErr.lastRunStatus).toBe("completed");
      expect((await store.listScheduleRuns(sErr.id))[0]?.status).toBe("completed");
    } finally {
      engine.close();
      await store.close();
    }
  });
});
