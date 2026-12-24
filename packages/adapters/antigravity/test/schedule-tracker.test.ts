import { afterEach, describe, expect, it, vi } from "vitest";

import { AntigravityScheduleTracker } from "../src/schedule-tracker.js";

describe("AntigravityScheduleTracker", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("keeps one-shot DurationSeconds timers armed on immediate completion, auto-expires them, and clears TimerCondition='any' on wake", () => {
    vi.useFakeTimers();
    let now = 10_000;
    const tracker = new AntigravityScheduleTracker({ now: () => now });

    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-timer-1",
      name: "default_api:schedule",
      status: "in_progress",
      args: JSON.stringify({
        input: { DurationSeconds: 5, Prompt: "check status" },
      }),
    });
    expect(tracker.hasActiveSchedules()).toBe(true);
    expect(tracker.hasBlockingSchedules()).toBe(true);

    now += 100;
    tracker.observeToolEvent({
      type: "tool.update",
      toolCallId: "tc-timer-1",
      status: "completed",
      rawOutput: "Tool is running as a background task with task id: session-abc/task-12",
    });
    expect(tracker.hasActiveSchedules()).toBe(true);
    expect(tracker.hasBlockingSchedules()).toBe(true);

    // Before fireAtMs + 1500ms grace period, the timer stays tracked.
    vi.advanceTimersByTime(6_000);
    expect(tracker.hasActiveSchedules()).toBe(true);

    // Past fireAtMs + 1500ms grace period, the fallback expiry timer cleans it up.
    vi.advanceTimersByTime(500);
    expect(tracker.hasActiveSchedules()).toBe(false);
    expect(tracker.hasBlockingSchedules()).toBe(false);

    // Timer with TimerCondition="any" is cleared on wake activity before its fire time.
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-timer-any",
      name: "schedule",
      status: "completed",
      rawInput: { DurationSeconds: 60, TimerCondition: "any", Prompt: "wait" },
      rawOutput: { taskId: "session-abc/task-13" },
    });
    expect(tracker.hasActiveSchedules()).toBe(true);

    tracker.onWakeActivity(now + 1_000);
    expect(tracker.hasActiveSchedules()).toBe(false);

    // Expired timer (fireAtMs <= now) is also cleared on wake activity.
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-timer-expired",
      name: "schedule",
      status: "completed",
      rawInput: { DurationSeconds: 10, Prompt: "due soon" },
      rawOutput: "Tool is running as a background task with task id: session-abc/task-14",
    });
    tracker.onWakeActivity(now + 10_000);
    expect(tracker.hasActiveSchedules()).toBe(false);
    tracker.dispose();
  });

  it("distinguishes daemon crons from non-daemon crons and preserves daemon crons on turn settle", () => {
    const now = 50_000;
    const tracker = new AntigravityScheduleTracker({ now: () => now });

    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-cron-daemon",
      name: "schedule",
      status: "completed",
      args: { CronExpression: "*/5 * * * *", IsDaemon: true, Prompt: "poll daemon" },
      rawOutput: "Tool is running as a background task with task id: sess/task-21",
    });
    expect(tracker.hasActiveSchedules()).toBe(true);
    expect(tracker.hasBlockingSchedules()).toBe(false);

    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-cron-blocking",
      name: "schedule",
      status: "completed",
      args: { CronExpression: "*/2 * * * *", MaxIterations: 3, Prompt: "poll turn" },
      rawOutput: "Tool is running as a background task with task id: sess/task-22",
    });
    expect(tracker.hasActiveSchedules()).toBe(true);
    expect(tracker.hasBlockingSchedules()).toBe(true);

    tracker.onNonDaemonTurnSettled();
    expect(tracker.hasActiveSchedules()).toBe(true);
    expect(tracker.hasBlockingSchedules()).toBe(false);
    tracker.dispose();
  });

  it("handles manage_task kill (full and short ids), list reconciliation, and clearAll", () => {
    vi.useFakeTimers();
    const tracker = new AntigravityScheduleTracker({ now: () => 1_000 });

    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-1",
      name: "schedule",
      status: "completed",
      args: { DurationSeconds: 120, Prompt: "first" },
      rawOutput: "Tool is running as a background task with task id: sess-1/task-1",
    });
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-2",
      name: "schedule",
      status: "completed",
      args: { DurationSeconds: 120, Prompt: "second" },
      rawOutput: "Tool is running as a background task with task id: sess-1/task-2",
    });
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-3",
      name: "schedule",
      status: "completed",
      args: { CronExpression: "0 * * * *", IsDaemon: true, Prompt: "third" },
      rawOutput: "Tool is running as a background task with task id: sess-1/task-3",
    });

    // Kill by short id via args.
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "kill-1",
      name: "manage_task",
      status: "in_progress",
      args: { Action: "kill", TaskId: "task-1" },
    });
    tracker.observeToolEvent({
      type: "tool.update",
      toolCallId: "kill-1",
      status: "completed",
      rawOutput: 'Task "sess-1/task-1" cancelled.',
    });
    expect(tracker.hasBlockingSchedules()).toBe(true);

    // Kill by full id parsed from output text when args omit TaskId.
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "kill-2",
      name: "default_api:manage_task",
      status: "completed",
      args: { Action: "kill" },
      rawOutput: 'Task "sess-1/task-2" killed',
    });
    expect(tracker.hasBlockingSchedules()).toBe(false);
    expect(tracker.hasActiveSchedules()).toBe(true);

    // List reconciliation removes tracked taskIds missing from the JSON list.
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "list-1",
      name: "manage_task",
      status: "completed",
      args: { Action: "list" },
      rawOutput: JSON.stringify([{ taskId: "sess-1/task-999", toolName: "run_command" }]),
    });
    expect(tracker.hasActiveSchedules()).toBe(false);

    // Re-add two schedules and clear with "No background tasks are currently running".
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-4",
      name: "schedule",
      status: "completed",
      args: { DurationSeconds: 60, Prompt: "fourth" },
      rawOutput: "Tool is running as a background task with task id: sess-1/task-4",
    });
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "list-empty",
      name: "manage_task",
      status: "completed",
      args: { Action: "list" },
      rawOutput: "No background tasks are currently running.",
    });
    expect(tracker.hasActiveSchedules()).toBe(false);

    // clearAll removes schedules and clears pending expiry timers.
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-5",
      name: "schedule",
      status: "completed",
      args: { DurationSeconds: 30, Prompt: "fifth" },
      rawOutput: "Tool is running as a background task with task id: sess-1/task-5",
    });
    expect(vi.getTimerCount()).toBe(1);
    tracker.clearAll();
    expect(tracker.hasActiveSchedules()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not track failed or explicitly ended schedule calls as active", () => {
    const tracker = new AntigravityScheduleTracker({ now: () => 5_000 });

    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-fail",
      name: "schedule",
      status: "in_progress",
      args: { DurationSeconds: 30, Prompt: "will fail" },
    });
    expect(tracker.hasActiveSchedules()).toBe(true);

    tracker.observeToolEvent({
      type: "tool.update",
      toolCallId: "tc-fail",
      status: "failed",
      rawOutput: "Invalid cron expression",
    });
    expect(tracker.hasActiveSchedules()).toBe(false);

    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-ended",
      name: "schedule",
      status: "completed",
      args: { DurationSeconds: 30, Prompt: "already cancelled" },
      rawOutput: "Schedule cancelled before arming",
    });
    expect(tracker.hasActiveSchedules()).toBe(false);
    tracker.dispose();
  });

  it("tracks non-daemon backgrounded run_command tasks and clears them on transcript completion or manage_task", () => {
    const tracker = new AntigravityScheduleTracker({ now: () => 5_000 });

    // Non-daemon run_command exceeding WaitMsBeforeAsync settles as completed with a background task id.
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-cmd-1",
      name: "run_command",
      status: "in_progress",
      args: { CommandLine: "sleep 12 && echo done", WaitMsBeforeAsync: 10000 },
    });
    tracker.observeToolEvent({
      type: "tool.update",
      toolCallId: "tc-cmd-1",
      status: "completed",
      rawOutput: "Tool is running as a background task with task id: sess-1/task-99",
    });
    expect(tracker.hasBlockingBackgroundCommands()).toBe(true);
    expect(tracker.hasBlockingSchedules()).toBe(false);

    // Daemon run_command (e.g. dev server) is NOT blocking.
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-cmd-daemon",
      name: "run_command",
      status: "completed",
      args: { CommandLine: "npm run dev", IsDaemon: true },
      rawOutput: "Tool is running as a background task with task id: sess-1/task-100",
    });
    expect(tracker.hasBlockingBackgroundCommands()).toBe(true);

    // Transcript SYSTEM_MESSAGE completion clears the non-daemon background command.
    tracker.reconcileCompletedTaskIds(["sess-1/task-99"]);
    expect(tracker.hasBlockingBackgroundCommands()).toBe(false);

    // manage_task(status COMPLETED) also clears a tracked background command.
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-cmd-2",
      name: "run_command",
      status: "completed",
      args: { CommandLine: "gh run view" },
      rawOutput: "Tool is running as a background task with task id: sess-1/task-101",
    });
    expect(tracker.hasBlockingBackgroundCommands()).toBe(true);
    tracker.observeToolEvent({
      type: "tool.call",
      toolCallId: "tc-status-1",
      name: "manage_task",
      status: "completed",
      args: { Action: "status", TaskId: "sess-1/task-101" },
      rawOutput: "Task: sess-1/task-101\nStatus: COMPLETED",
    });
    expect(tracker.hasBlockingBackgroundCommands()).toBe(false);
    tracker.dispose();
  });
});
