import { z } from "zod";
import { hostThreadIdSchema } from "./ids.js";
import { NATIVE_CODEX_GOAL_MAX_OBJECTIVE_CHARS } from "./web-constants.js";

export const NATIVE_CODEX_GOAL_METHOD = "codexhost/thread/goal";
export const nativeCodexGoalInvocation = /^\/goal(?:\s|$)/u;
export { NATIVE_CODEX_GOAL_MAX_OBJECTIVE_CHARS };

const thread = { threadId: hostThreadIdSchema };
export const nativeCodexGoalRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({ ...thread, action: z.enum(["get", "pause", "resume", "clear"]) }),
  z.strictObject({
    ...thread,
    action: z.enum(["create", "edit"]),
    objective: z
      .string()
      .trim()
      .min(1)
      .refine(
        (objective) => Array.from(objective).length <= NATIVE_CODEX_GOAL_MAX_OBJECTIVE_CHARS,
        `A goal objective can have up to ${NATIVE_CODEX_GOAL_MAX_OBJECTIVE_CHARS} characters.`,
      ),
  }),
]);

export const nativeCodexGoalResultSchema = z.object({
  goal: z
    .object({
      threadId: hostThreadIdSchema,
      objective: z.string(),
      status: z.enum(["active", "paused", "blocked", "usageLimited", "budgetLimited", "complete"]),
      tokenBudget: z.int().positive().nullable().default(null),
      tokensUsed: z.int().nonnegative(),
      timeUsedSeconds: z.int().nonnegative(),
    })
    .nullable(),
});

export type NativeCodexGoal = NonNullable<z.infer<typeof nativeCodexGoalResultSchema>["goal"]>;

/** Last confirmed native state; an unsuccessful read must not erase a visible goal. */
export interface NativeCodexGoalView {
  goal: NativeCodexGoal | null;
  error: string | null;
}
