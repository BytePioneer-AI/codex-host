import { RpcError } from "./transport.ts";
import type { nativeCodexGoalResultSchema } from "@codexhost/shared-contracts";

export const goalUsage = "/goal [<objective> | edit <objective> | pause | resume | clear]";
export const goalCommand = {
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
