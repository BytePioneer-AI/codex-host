import type { StateDotState } from "@deepseek-ai/dsh-client-ui-primitives";
import type { TodoItem } from "@deepseek-ai/dsh-tool-todo/client";

/** Visual presentation state for one todo item marker and label. */
export interface TodoItemVisualState {
  readonly dotState: StateDotState;
  readonly shimmer: boolean;
  readonly inheritColor: boolean;
  readonly pendingRing: boolean;
}

/** Derived progress and visual state for the TodoPanel header. */
export interface TodoHeaderVisualState extends TodoItemVisualState {
  readonly status: TodoItem["status"];
  readonly done: number;
  readonly total: number;
  readonly ratio: number;
  readonly isAllDone: boolean;
  readonly activeContent: string | undefined;
}

/** Local exhaustiveness helper — client packages do not depend on `dsh-llm`. */
/* v8 ignore next 3 -- closed-union backstop; only reached if status is forged */
function assertNever(value: never): never {
  throw new Error(`unreachable todo status: ${String(value)}`);
}

/** Map a todo item status onto its static or animated visual state. */
export function resolveTodoItemVisualState(
  status: TodoItem["status"],
  running: boolean,
): TodoItemVisualState {
  switch (status) {
    case "completed":
      return { dotState: "done", shimmer: false, inheritColor: false, pendingRing: false };
    case "in_progress":
      return running
        ? { dotState: "ongoing", shimmer: true, inheritColor: true, pendingRing: false }
        : { dotState: "idle", shimmer: false, inheritColor: false, pendingRing: false };
    case "pending":
      return { dotState: "idle", shimmer: false, inheritColor: false, pendingRing: true };
    /* v8 ignore next -- closed TodoItem status union */
    default:
      return assertNever(status);
  }
}

/** Derive header counts and visual state from the current todos and session run state. */
export function resolveTodoHeaderVisualState(
  todos: readonly TodoItem[],
  running: boolean,
  collapsed: boolean,
): TodoHeaderVisualState {
  const total = todos.length;
  const done = todos.filter((item) => item.status === "completed").length;
  const activeItem = todos.find((item) => item.status === "in_progress");
  const isAllDone = total > 0 && done === total;
  const status: TodoItem["status"] = isAllDone
    ? "completed"
    : activeItem !== undefined
      ? "in_progress"
      : "pending";
  const itemState = resolveTodoItemVisualState(status, running);
  return {
    status,
    done,
    total,
    ratio: total > 0 ? done / total : 0,
    isAllDone,
    activeContent: activeItem?.content,
    ...itemState,
    shimmer: collapsed && itemState.shimmer,
  };
}
