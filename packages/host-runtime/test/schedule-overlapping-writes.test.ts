import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MappingStore } from "@codexhost/mapping-store";
import { ScheduleEngine } from "../src/schedule-engine.js";

const MINUTE_MS = 60_000;

describe("ScheduleEngine changes that overlap on one schedule", () => {
  let directory: string;
  let store: MappingStore;
  let engine: ScheduleEngine;
  let nowMs: number;
  const sendDirectThread = vi.fn(async ({ threadId }: { threadId: string; message: string }) => ({
    threadId,
    turnId: "turn-1",
    harnessId: "codex",
    status: "running" as const,
    next: { read: "", wait: "" },
  }));
  const validateCwd = vi.fn<(cwd: string) => Promise<void>>();

  beforeEach(async () => {
    vi.clearAllMocks();
    directory = await mkdtemp(path.join(os.tmpdir(), "codexhost-schedule-overlap-"));
    store = new MappingStore({ directory });
    await store.initialize();
    nowMs = Date.parse("2026-06-15T10:00:00Z");
    engine = new ScheduleEngine({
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
    await engine.start();
  });

  afterEach(async () => {
    engine.close();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  const create = async () =>
    (
      await engine.create({
        name: "Ping",
        prompt: "saved prompt",
        trigger: { kind: "every", intervalMinutes: 5, anchorAt: nowMs, timezone: "UTC" },
        target: { kind: "thread", threadId: "t-1" },
      })
    ).schedule.id;
  const expectSaved = async (id: string, expected: object) => {
    expect((await engine.get({ id })).schedule).toMatchObject(expected);
    expect(await store.getSchedule(id)).toMatchObject(expected);
  };
  const failNextSave = () =>
    vi.spyOn(store, "saveSchedule").mockRejectedValueOnce(new Error("disk full"));

  it("does not run a schedule whose pause is being saved as the timer fires", async () => {
    const id = await create();
    nowMs += 5 * MINUTE_MS;
    const pausing = engine.pause({ id });
    await engine.tickNow();
    await pausing;
    await engine.waitForIdle();
    expect(sendDirectThread).not.toHaveBeenCalled();
    await expectSaved(id, { status: "paused", nextRunAt: null, runNumber: 0 });
  });

  it("keeps a pause and the count when a finished run is being counted", async () => {
    const id = await create();
    const saveSchedule = store.saveSchedule.bind(store);
    let counting = false;
    let pausing: Promise<unknown> | undefined;
    vi.spyOn(store, "saveSchedule").mockImplementation((record) => {
      const saved = saveSchedule(record);
      if (record.completedRuns === 1 && !counting) {
        counting = true;
        pausing = engine.pause({ id });
      }
      return saved;
    });
    await engine.runNow({ id });
    await engine.waitForIdle();
    await pausing;
    await expectSaved(id, { status: "paused", completedRuns: 1, lastRunStatus: "completed" });
  });

  it("keeps a pause made while a missed run is being recorded", async () => {
    const id = await create();
    const recordSkip = store.appendOrCoalesceSkipScheduleRun.bind(store);
    let pausing: Promise<unknown> | undefined;
    vi.spyOn(store, "appendOrCoalesceSkipScheduleRun").mockImplementationOnce((run) => {
      pausing = engine.pause({ id });
      return recordSkip(run);
    });
    nowMs += 10 * MINUTE_MS;
    await engine.tickNow();
    await pausing;
    await expectSaved(id, {
      status: "paused",
      nextRunAt: null,
      lastRunStatus: "skipped_missed",
    });
  });

  it("gives a missed run and an overlapping manual run their own numbers", async () => {
    const id = await create();
    const recordSkip = store.appendOrCoalesceSkipScheduleRun.bind(store);
    let running: Promise<unknown> | undefined;
    vi.spyOn(store, "appendOrCoalesceSkipScheduleRun").mockImplementationOnce((run) => {
      running = engine.runNow({ id });
      return recordSkip(run);
    });
    nowMs += 10 * MINUTE_MS;
    await engine.tickNow();
    await running;
    await engine.waitForIdle();
    const runs = await store.listScheduleRuns(id);
    expect(runs.map((run) => [run.runNumber, run.status]).sort()).toEqual([
      [1, "skipped_missed"],
      [2, "completed"],
    ]);
    await expectSaved(id, { runNumber: 2, lastRunStatus: "completed" });
  });

  it("keeps a pause made while an edit is checking its working directory", async () => {
    const id = await create();
    validateCwd.mockImplementationOnce(async () => {
      await engine.pause({ id });
    });
    await engine.update({
      id,
      target: { kind: "new_thread", harnessId: "codex", cwd: "/tmp", sessionMode: "per_run" },
    });
    await expectSaved(id, { status: "paused", target: { kind: "new_thread" } });
  });

  it("does not save a failed pause with an overlapping edit", async () => {
    const id = await create();
    failNextSave();
    const pausing = expect(engine.pause({ id })).rejects.toThrow("disk full");
    await engine.update({ id, name: "Renamed" });
    await pausing;
    await expectSaved(id, { name: "Renamed", status: "active", enabled: true });
  });

  it("keeps the timer armed when a pause fails during a tick", async () => {
    const id = await create();
    failNextSave();
    const pausing = expect(engine.pause({ id })).rejects.toThrow("disk full");
    await engine.tickNow();
    await pausing;
    expect(engine.hasActiveTimer).toBe(true);
    await expectSaved(id, { status: "active", enabled: true });
  });

  it("does not deliver a prompt whose edit fails to save", async () => {
    const id = await create();
    let failSave = (_error: Error) => {};
    const sent = new Promise<void>((resolve) => {
      sendDirectThread.mockImplementationOnce(async ({ threadId }) => {
        resolve();
        return {
          threadId,
          turnId: "turn-1",
          harnessId: "codex",
          status: "running" as const,
          next: { read: "", wait: "" },
        };
      });
    });
    const appendRun = store.appendScheduleRun.bind(store);
    let editing: Promise<unknown> | undefined;
    vi.spyOn(store, "appendScheduleRun").mockImplementationOnce(async (run) => {
      await appendRun(run);
      vi.spyOn(store, "saveSchedule").mockImplementationOnce(
        () => new Promise((_resolve, reject) => (failSave = reject)),
      );
      editing = expect(engine.update({ id, prompt: "unsaved prompt" })).rejects.toThrow(
        "disk full",
      );
    });
    await engine.runNow({ id });
    // The run's own saves wait for the edit, so the edit has to fail before the run can finish.
    await sent;
    failSave(new Error("disk full"));
    await editing;
    await engine.waitForIdle();
    expect(sendDirectThread.mock.calls[0]?.[0].message).toContain("saved prompt");
    expect(sendDirectThread.mock.calls[0]?.[0].message).not.toContain("unsaved prompt");
    await expectSaved(id, { prompt: "saved prompt", completedRuns: 1 });
  });
});
