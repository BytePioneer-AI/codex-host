import { z } from "zod";

import { roleSlugSchema } from "./agent-role.js";
import { harnessIdSchema, hostThreadIdSchema, hostTurnIdSchema } from "./ids.js";

const nonBlankTextSchema = z.string().refine((value) => value.trim().length > 0, {
  message: "Value must not be empty or whitespace",
});

export { THREAD_HANDOFF_METHOD, WEB_HANDOFF_PROJECTION } from "./web-constants.js";
export const THREAD_HANDOFF_CAPABILITIES_METHOD = "codexhost/thread/handoff/capabilities";
export const THREAD_HANDOFF_HISTORY_METHOD = "codexhost/thread/handoff/history";

export const threadHandoffCapabilitiesResultSchema = z.object({ watchRebindV1: z.boolean() });
export type ThreadHandoffCapabilitiesResult = z.infer<typeof threadHandoffCapabilitiesResultSchema>;

export const threadHandoffExpectedGroupMemberSchema = z
  .object({
    roomId: nonBlankTextSchema.max(128),
    memberId: nonBlankTextSchema.max(128),
  })
  .strict();

export type ThreadHandoffExpectedGroupMember = z.infer<
  typeof threadHandoffExpectedGroupMemberSchema
>;

export const threadHandoffParamsSchema = z
  .object({
    sourceThreadId: hostThreadIdSchema,
    lastTurnId: hostTurnIdSchema.optional(),
    targetHarnessId: harnessIdSchema,
    targetModel: nonBlankTextSchema.max(1_024).optional(),
    targetThinkingOptionId: nonBlankTextSchema
      .max(128)
      .regex(/^[A-Za-z0-9._~-]+$/u, "Thinking option ID must use transport-safe characters")
      .optional(),
    /**
     * Hand off to a configured Role. The Host reads the Role and uses its Harness, Model,
     * Thinking option, instructions, and identity. `targetHarnessId` must equal the Role's
     * Harness; explicit `targetModel` / `targetThinkingOptionId` still take precedence.
     */
    targetRoleSlug: roleSlugSchema.optional(),
    rebindGroupMembers: z.boolean().optional(),
    rebindWatches: z.boolean().optional(),
    expectedGroupMember: threadHandoffExpectedGroupMemberSchema.optional(),
  })
  .strict();

export type ThreadHandoffParams = z.infer<typeof threadHandoffParamsSchema>;

export const threadHandoffReboundGroupSchema = z.object({
  roomId: nonBlankTextSchema.max(128),
  roomTitle: nonBlankTextSchema,
  memberId: nonBlankTextSchema.max(128),
  displayName: nonBlankTextSchema,
});

export type ThreadHandoffReboundGroup = z.infer<typeof threadHandoffReboundGroupSchema>;

export const threadHandoffGroupRebindFailureSchema = z.object({
  roomId: nonBlankTextSchema.max(128).optional(),
  roomTitle: nonBlankTextSchema.optional(),
  memberId: nonBlankTextSchema.max(128).optional(),
  displayName: nonBlankTextSchema.optional(),
  message: nonBlankTextSchema,
});

export type ThreadHandoffGroupRebindFailure = z.infer<typeof threadHandoffGroupRebindFailureSchema>;

const watchIdentitySchema = z.object({
  id: nonBlankTextSchema,
  provider: nonBlankTextSchema.max(128),
  kind: nonBlankTextSchema.max(128),
  threadId: nonBlankTextSchema.optional(),
  memberCount: z.int().positive().optional(),
  hostId: nonBlankTextSchema.optional(),
});

function hasWatchThread(item: { kind: string; threadId?: string | undefined }) {
  return item.kind === "watchSet" || item.threadId !== undefined;
}

export const threadHandoffReboundWatchSchema = watchIdentitySchema
  .extend({
    previousState: nonBlankTextSchema,
    status: z.enum(["rebound"]),
  })
  .refine(hasWatchThread, "A single watch requires a Thread identifier");
export type ThreadHandoffReboundWatch = z.infer<typeof threadHandoffReboundWatchSchema>;

export const threadHandoffInFlightWatchSchema = watchIdentitySchema
  .extend({
    reason: nonBlankTextSchema,
  })
  .refine(hasWatchThread, "A single watch requires a Thread identifier");
export type ThreadHandoffInFlightWatch = z.infer<typeof threadHandoffInFlightWatchSchema>;

export const threadHandoffWatchRebindFailureSchema = watchIdentitySchema.partial().extend({
  code: nonBlankTextSchema.optional(),
  message: nonBlankTextSchema,
});
export type ThreadHandoffWatchRebindFailure = z.infer<typeof threadHandoffWatchRebindFailureSchema>;

export const threadHandoffMetadataSchema = z
  .object({
    sourceThreadId: hostThreadIdSchema,
    sourceHarnessId: harnessIdSchema,
    sourceHarnessLabel: nonBlankTextSchema.max(256).optional(),
    sourceModel: nonBlankTextSchema.max(1_024).optional(),
    targetHarnessId: harnessIdSchema,
    targetHarnessLabel: nonBlankTextSchema.max(256).optional(),
    targetModel: nonBlankTextSchema.max(1_024).optional(),
    totalTurns: z.number().int().min(1),
    boundaryTurnNumber: z.number().int().min(1),
    includedTurnNumbers: z.array(z.number().int().min(1)),
    omittedTurns: z.number().int().min(0),
    preview: z.string().max(32_000),
    createdAtMs: z.number().int().nonnegative(),
  })
  .strict();

export type ThreadHandoffMetadata = z.infer<typeof threadHandoffMetadataSchema>;

export const threadHandoffHistoryTurnSchema = z.object({
  turnNumber: z.number().int().positive(),
  messages: z.array(
    z.object({
      id: z.string(),
      role: z.enum(["user", "agent"]),
      text: z.string(),
    }),
  ),
});

export const threadHandoffHistoryParamsSchema = z.strictObject({
  targetThreadId: hostThreadIdSchema,
  beforeTurn: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});

export const threadHandoffHistoryPageSchema = z.object({
  turns: z.array(threadHandoffHistoryTurnSchema),
  nextBeforeTurn: z.number().int().positive().nullable(),
  sourceHandoff: threadHandoffMetadataSchema.nullable(),
});

export type ThreadHandoffHistoryPage = z.infer<typeof threadHandoffHistoryPageSchema>;

export const threadHandoffResultSchema = z.object({
  threadId: hostThreadIdSchema,
  handoff: threadHandoffMetadataSchema,
  reboundGroups: z.array(threadHandoffReboundGroupSchema).optional(),
  groupRebindFailures: z.array(threadHandoffGroupRebindFailureSchema).optional(),
  reboundWatches: z.array(threadHandoffReboundWatchSchema).optional(),
  inFlightWatches: z.array(threadHandoffInFlightWatchSchema).optional(),
  watchRebindFailures: z.array(threadHandoffWatchRebindFailureSchema).optional(),
});

export type ThreadHandoffResult = z.infer<typeof threadHandoffResultSchema>;
