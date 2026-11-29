import { RpcError } from "./transport.ts";
import {
  NATIVE_CODEX_GOAL_METHOD,
  nativeCodexGoalResultSchema,
  type NativeCodexGoal,
  type NativeCodexGoalView,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChThreadHistory } from "./ch-thread-history.ts";

export const goalUsage = "/goal [<objective> | edit <objective> | pause | resume | clear]";
export const goalCommand = {
  definitionId: "@deepseek-ai/dsh-command-goal",
  name: "goal",
  description: "View or manage this thread's goal",
  input: { hint: goalUsage.slice("/goal ".length) },
};

export function parseGoalArguments(text: string) {
  if (!text) return { action: "get" };
  const [, verb, rest] = /^(\S+)(?:\s+([\s\S]*))?$/u.exec(text) ?? [];
  const action = verb?.toLowerCase();
  const value = rest?.trim() ?? "";
  switch (action) {
    case "pause":
    case "resume":
    case "clear":
      if (!value) return { action };
      break;
    case "edit":
      if (value) return { action: "edit", objective: value };
      throw new RpcError(
        "goal/invalid-arguments",
        "Provide a new objective: /goal edit <objective>",
      );
    default:
      return { action: "create", objective: text };
  }
  throw new RpcError("goal/invalid-arguments", `Usage: ${goalUsage}`);
}

const statusLabels = {
  active: "active",
  paused: "paused",
  blocked: "stalled",
  usageLimited: "usage limited",
  budgetLimited: "limited by budget",
  complete: "complete",
};

export function goalReceipt(
  goal: (typeof nativeCodexGoalResultSchema)["_output"]["goal"],
  cleared: boolean,
): string {
  if (!goal)
    return cleared
      ? "Goal cleared."
      : "No goal set for this thread. Run /goal <objective> to create one.";
  const budget = goal.tokenBudget == null ? "" : ` / ${goal.tokenBudget}`;
  return `Goal ${statusLabels[goal.status]}\n${goal.objective}\nTokens: ${goal.tokensUsed}${budget} · Time: ${goal.timeUsedSeconds}s`;
}

/** Reconcile native goal invalidations without allowing an old read to undo a command. */
export class ChNativeGoals {
  private readonly states = new WeakMap<
    ChThreadHistory,
    { revision: number; loading: boolean; dirty: boolean }
  >();

  constructor(private readonly host: ChHostClient) {}

  private state(view: ChThreadHistory) {
    let state = this.states.get(view);
    if (!state) {
      state = { revision: 0, loading: false, dirty: false };
      this.states.set(view, state);
    }
    return state;
  }

  revision(view: ChThreadHistory): number {
    return this.state(view).revision;
  }

  confirm(view: ChThreadHistory, goal: NativeCodexGoal | null, readRevision?: number): void {
    if (readRevision !== undefined && readRevision !== this.revision(view)) return;
    this.state(view).revision += 1;
    view.log.setProjection("codexGoal", { goal, error: null });
  }

  async refresh(view: ChThreadHistory, current: () => boolean): Promise<void> {
    const state = this.state(view);
    if (state.loading) {
      state.dirty = true;
      return;
    }
    state.loading = true;
    state.dirty = false;
    const revision = state.revision;
    try {
      const { goal } = nativeCodexGoalResultSchema.parse(
        await this.host.request(NATIVE_CODEX_GOAL_METHOD, {
          threadId: view.thread.id,
          action: "get",
        }),
      );
      if (goal && goal.threadId !== view.thread.id)
        throw new Error("Goal belongs to another Thread");
      if (current() && revision === state.revision)
        view.log.setProjection("codexGoal", { goal, error: null });
    } catch (error) {
      if (current() && revision === state.revision) {
        const previous = view.log.projections.codexGoal as NativeCodexGoalView | undefined;
        if (previous?.goal)
          view.log.setProjection("codexGoal", {
            goal: previous.goal,
            error: error instanceof Error ? error.message : "Could not refresh the native goal",
          });
      }
    } finally {
      state.loading = false;
      if (state.dirty && current()) void this.refresh(view, current);
    }
  }
}
