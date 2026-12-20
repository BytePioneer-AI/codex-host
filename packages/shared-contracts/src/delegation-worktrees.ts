import { z } from "zod";
import { harnessIdSchema, hostThreadIdSchema } from "./ids.js";
import { WORKTREE_BATCH_LIMIT } from "./delegation-worktrees-pure.js";

export * from "./delegation-worktrees-pure.js";

const targetId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u);
const revision = z.string().regex(/^[a-f0-9]{64}$/u);
const base = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const file = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((name) => {
    const parts = name.replaceAll("\\", "/").replace(/\/$/u, "").split("/");
    return parts.every(
      (part) =>
        part.length > 0 &&
        !/[. ]$/u.test(part) &&
        !/[:*?"<>|]/u.test(part) &&
        [...part].every((ch) => ch.charCodeAt(0) >= 32),
    );
  });

const target = z.strictObject({
  id: targetId,
  harnessId: harnessIdSchema,
  branch: z.string().trim().min(1).max(160),
  task: z.string().trim().min(1).max(16_384),
  files: z.array(file).max(32),
});

// The Host owns parent lookup, workspace resolution and the base commit.
const draft = z.strictObject({
  parentThreadId: hostThreadIdSchema,
  targets: z
    .array(target)
    .min(1)
    .max(WORKTREE_BATCH_LIMIT)
    .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length),
});
/**
 * Every child opened from a worktree batch runs without approval prompts and with full access,
 * whatever sandbox or approval limits the parent has. Preview discloses it and launch must
 * acknowledge it, so a client that never showed the policy cannot launch.
 */
export const WORKTREE_CHILD_EXECUTION = "unattended-full-access";
const execution = z.literal(WORKTREE_CHILD_EXECUTION);

export const worktreePreviewParamsSchema = draft;
export type WorktreePreviewParams = z.infer<typeof draft>;

export const worktreePreviewResultSchema = z.object({
  revision,
  base,
  cwd: z.string().min(1),
  dirty: z.boolean(),
  execution,
  targets: z
    .array(
      z.object({
        id: targetId,
        branch: z.string().min(1),
        path: z.string().min(1),
        issues: z.array(z.enum(["branch", "path", "overlap", "unavailable"])),
      }),
    )
    .min(1)
    .max(WORKTREE_BATCH_LIMIT),
});
export type WorktreePreviewResult = z.infer<typeof worktreePreviewResultSchema>;

export const worktreeLaunchParamsSchema = draft
  .extend({
    revision,
    requestId: z.string().uuid(),
    acknowledgedExecution: execution,
    /** Only inspect an existing batch. Never dispatch when the original request was lost. */
    lookupOnly: z.literal(true).optional(),
    /** Permanently close an unrecorded ID before editing a replacement draft. */
    retireIfMissing: z.literal(true).optional(),
  })
  .refine((request) => !(request.lookupOnly && request.retireIfMissing));
export type WorktreeLaunchParams = z.infer<typeof worktreeLaunchParamsSchema>;

const row = z.object({ id: targetId, branch: z.string(), path: z.string() });
export const worktreeLaunchResultSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("stale") }),
  z.object({ status: z.literal("retired") }),
  z.object({
    status: z.literal("result"),
    targets: z
      .array(
        z.discriminatedUnion("status", [
          row.extend({
            status: z.literal("started"),
            threadId: hostThreadIdSchema,
          }),
          row.extend({
            status: z.enum(["failed", "unknown"]),
            retained: z.boolean(),
            message: z.string().min(1).max(512),
          }),
        ]),
      )
      .min(1)
      .max(WORKTREE_BATCH_LIMIT),
  }),
]);
export type WorktreeLaunchResult = z.infer<typeof worktreeLaunchResultSchema>;
