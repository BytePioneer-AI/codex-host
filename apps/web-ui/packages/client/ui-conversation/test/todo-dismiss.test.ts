import { describe, expect, it, vi } from "vitest";
import type { TodoItem } from "@deepseek-ai/dsh-tool-todo/client";
import { TodoDismissStore, todoSnapshotSignature } from "../src/client/skeleton/todo-dismiss.ts";

const doneList: readonly TodoItem[] = [
  { status: "completed", content: "Inspect TodoPanel" },
  { status: "completed", content: "Add dismiss button" },
];

describe("todoSnapshotSignature", () => {
  it("changes on status, content, order, or length changes and avoids delimiter collisions", () => {
    const base = todoSnapshotSignature(doneList);
    expect(todoSnapshotSignature([...doneList])).toBe(base);
    expect(
      todoSnapshotSignature([
        { status: "completed", content: "Inspect TodoPanel" },
        { status: "in_progress", content: "Add dismiss button" },
      ]),
    ).not.toBe(base);
    expect(
      todoSnapshotSignature([
        { status: "completed", content: "Add dismiss button" },
        { status: "completed", content: "Inspect TodoPanel" },
      ]),
    ).not.toBe(base);
    expect(todoSnapshotSignature([{ status: "completed", content: "a|b" }])).not.toBe(
      todoSnapshotSignature([
        { status: "completed", content: "a" },
        { status: "completed", content: "b" },
      ]),
    );
  });
});

describe("TodoDismissStore", () => {
  it("isolates dismissals by session and keeps dismissed snapshots hidden until todos change", () => {
    const store = new TodoDismissStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    const sig1 = todoSnapshotSignature(doneList);
    store.dismiss("session-a", sig1);

    expect(store.getDismissedSignature("session-a")).toBe(sig1);
    expect(store.getDismissedSignature("session-b")).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);

    // Repeating the same dismissal is a no-op.
    store.dismiss("session-a", sig1);
    expect(listener).toHaveBeenCalledTimes(1);

    // Transient empty snapshot during session switch does not drop the dismissal.
    store.reconcile("session-a", undefined);
    expect(store.getDismissedSignature("session-a")).toBe(sig1);

    // Reconciling the same snapshot keeps it dismissed.
    store.reconcile("session-a", sig1);
    expect(store.getDismissedSignature("session-a")).toBe(sig1);

    // Once the agent updates the todo list, the stale dismissal clears so even returning to sig1 later stays visible.
    const sig2 = todoSnapshotSignature([
      ...doneList,
      { status: "in_progress", content: "Verify screenshots" },
    ]);
    store.reconcile("session-a", sig2);
    expect(store.getDismissedSignature("session-a")).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
  });
});
