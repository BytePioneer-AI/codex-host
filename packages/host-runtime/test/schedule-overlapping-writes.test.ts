import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { MappingStore } from "@codexhost/mapping-store";
import { ScheduleEngine } from "../src/schedule-engine.js";

it("ScheduleEngine keeps a pause and an edit that overlap the engine's own schedule writes", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-schedule-overlap-"));
  const store = new MappingStore({ directory });
  await store.initialize();
  let nowMs = Date.parse("2026-06-15T10:00:00Z");
  const sendDirectThread = vi.fn(async ({ threadId }: { threadId: string }) => ({
    threadId,
    turnId: "turn-1",
    harnessId: "codex",
    status: "running" as const,
    next: { read: "", wait: "" },
  }));
  const validateCwd = vi.fn<(cwd: string) => Promise<void>>();
  const engine = new ScheduleEngine({
    store,
    now: () => nowMs,
    pollTurnIntervalMs: 10,
    sendDirectThread,
    startNewThread: async () => {
      throw new Error("unused");
    },
    readThread: async ({ threadId }) => ({
      threadId,
      harnessId: "codex",
      status: "completed",
      turn: { turnId: "turn-1", status: "completed" },
      progress: [],
      result: { availability: "available", text: "Done" },
    }),
    postGroupMessage: async () => {
      throw new Error("unused");
    },
    validateCwd,
  });
  const create = async (name: string) =>
    (
      await engine.create({
        name,
        prompt: "ping",
        trigger: { kind: "every", intervalMinutes: 5, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-1" },
      })
    ).schedule.id;
  const expectSaved = async (id: string, expected: object) => {
    expect((await engine.get({ id })).schedule).toMatchObject(expected);
    expect(await store.getSchedule(id)).toMatchObject(expected);
  };

  try {
    await engine.start();

    // The timer fires while the pause is still being written.
    const dueId = await create("Due");
    nowMs += 5 * 60_000;
    const pausingDue = engine.pause({ id: dueId });
    await engine.tickNow();
    await pausingDue;
    await engine.waitForIdle();
    expect(sendDirectThread).not.toHaveBeenCalled();
    await expectSaved(dueId, { status: "paused", nextRunAt: null, runNumber: 0 });

    // The pause arrives while the finished run is being counted.
    const finishingId = await create("Finishing");
    const saveSchedule = store.saveSchedule.bind(store);
    let counting = false;
    let pausingFinished: Promise<unknown> | undefined;
    const saveSpy = vi.spyOn(store, "saveSchedule").mockImplementation((record) => {
      const saved = saveSchedule(record);
      if (record.completedRuns === 1 && !counting) {
        counting = true;
        pausingFinished = engine.pause({ id: finishingId });
      }
      return saved;
    });
    await engine.runNow({ id: finishingId });
    await engine.waitForIdle();
    await pausingFinished;
    await expectSaved(finishingId, {
      status: "paused",
      completedRuns: 1,
      lastRunStatus: "completed",
    });
    saveSpy.mockRestore();

    // The pause arrives while a missed run is being recorded.
    const missedId = await create("Missed");
    const recordSkip = store.appendOrCoalesceSkipScheduleRun.bind(store);
    vi.spyOn(store, "appendOrCoalesceSkipScheduleRun").mockImplementationOnce(async (run) => {
      await engine.pause({ id: missedId });
      return recordSkip(run);
    });
    nowMs += 10 * 60_000;
    await engine.tickNow();
    await expectSaved(missedId, {
      status: "paused",
      nextRunAt: null,
      lastRunStatus: "skipped_missed",
    });

    // The pause arrives while an edit is checking its working directory.
    const editedId = await create("Edited");
    validateCwd.mockImplementationOnce(async () => {
      await engine.pause({ id: editedId });
    });
    await engine.update({
      id: editedId,
      target: { kind: "new_thread", harnessId: "codex", cwd: "/tmp", sessionMode: "per_run" },
    });
    await expectSaved(editedId, { status: "paused", target: { kind: "new_thread" } });

    // A pause that cannot be saved does not take effect.
    const unsavedId = await create("Unsaved");
    vi.spyOn(store, "saveSchedule").mockRejectedValueOnce(new Error("disk full"));
    await expect(engine.pause({ id: unsavedId })).rejects.toThrow("disk full");
    await expectSaved(unsavedId, { status: "active", enabled: true });
  } finally {
    engine.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
});
