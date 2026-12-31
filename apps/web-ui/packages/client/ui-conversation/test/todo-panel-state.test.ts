import { describe, expect, it } from "vitest";
import type { TodoItem } from "@deepseek-ai/dsh-tool-todo/client";
import {
  resolveTodoHeaderVisualState,
  resolveTodoItemVisualState,
} from "../src/client/skeleton/todo-panel-state.ts";

const partialPlan: readonly TodoItem[] = [
  { status: "completed", content: "Inspect TodoPanel" },
  { status: "completed", content: "Trace running signal" },
  { status: "in_progress", content: "Verify idle state" },
  { status: "pending", content: "Open pull request" },
];

describe("todo-panel-state", () => {
  it("animates in_progress items only while the session is running", () => {
    expect(resolveTodoItemVisualState("in_progress", true)).toEqual({
      dotState: "ongoing",
      shimmer: true,
      inheritColor: true,
      pendingRing: false,
    });
    expect(resolveTodoItemVisualState("in_progress", false)).toEqual({
      dotState: "idle",
      shimmer: false,
      inheritColor: false,
      pendingRing: false,
    });
    expect(resolveTodoItemVisualState("completed", false)).toEqual({
      dotState: "done",
      shimmer: false,
      inheritColor: false,
      pendingRing: false,
    });
    expect(resolveTodoItemVisualState("pending", true)).toEqual({
      dotState: "idle",
      shimmer: false,
      inheritColor: false,
      pendingRing: true,
    });
  });

  it("stops header animation when idle while preserving confirmed 2/4 progress", () => {
    const runningHeader = resolveTodoHeaderVisualState(partialPlan, true, true);
    expect(runningHeader).toMatchObject({
      status: "in_progress",
      done: 2,
      total: 4,
      ratio: 0.5,
      isAllDone: false,
      activeContent: "Verify idle state",
      dotState: "ongoing",
      shimmer: true,
      inheritColor: true,
      pendingRing: false,
    });

    const expandedRunning = resolveTodoHeaderVisualState(partialPlan, true, false);
    expect(expandedRunning.dotState).toBe("ongoing");
    expect(expandedRunning.shimmer).toBe(false);

    const idleHeader = resolveTodoHeaderVisualState(partialPlan, false, true);
    expect(idleHeader).toMatchObject({
      status: "in_progress",
      done: 2,
      total: 4,
      ratio: 0.5,
      isAllDone: false,
      activeContent: "Verify idle state",
      dotState: "idle",
      shimmer: false,
      inheritColor: false,
      pendingRing: false,
    });
  });

  it("keeps completed and pending headers non-animated regardless of run state", () => {
    const completedPlan: readonly TodoItem[] = partialPlan.map((item) => ({
      ...item,
      status: "completed",
    }));
    expect(resolveTodoHeaderVisualState(completedPlan, true, true)).toMatchObject({
      status: "completed",
      done: 4,
      total: 4,
      isAllDone: true,
      dotState: "done",
      shimmer: false,
    });

    const pendingPlan: readonly TodoItem[] = partialPlan.map((item) => ({
      ...item,
      status: "pending",
    }));
    expect(resolveTodoHeaderVisualState(pendingPlan, true, true)).toMatchObject({
      status: "pending",
      done: 0,
      total: 4,
      isAllDone: false,
      dotState: "idle",
      pendingRing: true,
      shimmer: false,
    });
  });
});
