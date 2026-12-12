import { z } from "zod";

import { installedPluginIdSchema } from "./harness-plugins.js";
import { harnessIdSchema, hostThreadIdSchema, hostTurnIdSchema } from "./ids.js";

const nonBlankTextSchema = z.string().refine((value) => value.trim().length > 0, {
  message: "Value must not be empty or whitespace",
});

export {
  THREAD_HANDOFF_METHOD,
  THREAD_HANDOFF_RETURN_METHOD,
  THREAD_HANDOFF_RETURN_PREVIEW_METHOD,
  THREAD_HANDOFF_LINK_METHOD,
  THREAD_HANDOFF_UNLINK_METHOD,
  THREAD_HANDOFF_CHAIN_METHOD,
  WEB_HANDOFF_PROJECTION,
} from "./web-constants.js";
export const THREAD_HANDOFF_CAPABILITIES_METHOD = "codexhost/thread/handoff/capabilities";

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
  code: nonBlankTextSchema.optional(),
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

export const threadHandoffReturnParamsSchema = z.strictObject({
  sourceThreadId: hostThreadIdSchema,
  targetThreadId: hostThreadIdSchema,
  lastTurnId: hostTurnIdSchema.optional(),
  previewRevision: z.string().min(1).max(128).optional(),
  rebindGroupMembers: z.boolean().optional(),
  rebindWatches: threadHandoffParamsSchema.shape.rebindWatches,
});
export type ThreadHandoffReturnParams = z.infer<typeof threadHandoffReturnParamsSchema>;

export const threadHandoffReturnMetadataSchema = threadHandoffMetadataSchema
  .pick({
    sourceThreadId: true,
    sourceHarnessId: true,
    sourceModel: true,
    targetHarnessId: true,
    targetModel: true,
    omittedTurns: true,
    preview: true,
    createdAtMs: true,
  })
  .extend({ includedTurns: z.int().nonnegative() });

export type ThreadHandoffReturnMetadata = z.infer<typeof threadHandoffReturnMetadataSchema>;

export const threadHandoffReturnResultSchema = threadHandoffResultSchema
  .omit({ handoff: true })
  .extend({
    handoffReturn: threadHandoffReturnMetadataSchema,
  });
export type ThreadHandoffReturnResult = z.infer<typeof threadHandoffReturnResultSchema>;

export const threadHandoffReturnPreviewResultSchema = z.object({
  handoffReturn: threadHandoffReturnMetadataSchema,
  legCount: z.int().nonnegative(),
  previewRevision: threadHandoffReturnParamsSchema.shape.previewRevision,
  lastTurnId: hostTurnIdSchema.optional(),
  canRebindGroupMembers: z.boolean(),
  /** The original subscription choice when recovering an accepted return. */
  pendingRebindWatches: z.boolean().optional(),
  pendingRebindGroupMembers: z.boolean().optional(),
});
export type ThreadHandoffReturnPreviewResult = z.infer<
  typeof threadHandoffReturnPreviewResultSchema
>;

export const threadHandoffLinkParamsSchema = z.strictObject({
  sourceThreadId: hostThreadIdSchema,
  targetThreadId: hostThreadIdSchema,
  createdAtMs: z.int().nonnegative().optional(),
  provider: installedPluginIdSchema,
});
export type ThreadHandoffLinkParams = z.infer<typeof threadHandoffLinkParamsSchema>;
export const threadHandoffLinkResultSchema = z.object({});
export type ThreadHandoffLinkResult = z.infer<typeof threadHandoffLinkResultSchema>;

export const threadHandoffUnlinkParamsSchema = threadHandoffLinkParamsSchema.pick({
  targetThreadId: true,
  provider: true,
});
export type ThreadHandoffUnlinkParams = z.infer<typeof threadHandoffUnlinkParamsSchema>;
export const threadHandoffUnlinkResultSchema = z.object({});
export type ThreadHandoffUnlinkResult = z.infer<typeof threadHandoffUnlinkResultSchema>;

export const threadHandoffChainParamsSchema = z.strictObject({ threadId: hostThreadIdSchema });
export type ThreadHandoffChainParams = z.infer<typeof threadHandoffChainParamsSchema>;
export const threadHandoffChainLinkSchema = z.object({
  kind: z.enum(["handoff", "return"]),
  sourceThreadId: hostThreadIdSchema,
  targetThreadId: hostThreadIdSchema,
  createdAtMs: z.int().nonnegative(),
  provider: installedPluginIdSchema.optional(),
});
export type ThreadHandoffChainLink = z.infer<typeof threadHandoffChainLinkSchema>;

export const THREAD_HANDOFF_CHAIN_MAX_THREADS = 32;
export const threadHandoffChainResultSchema = z.object({
  headThreadId: hostThreadIdSchema,
  threads: z
    .array(
      z.object({
        threadId: hostThreadIdSchema,
        receivedAtMs: z.int().nonnegative().optional(),
      }),
    )
    .min(1)
    .max(THREAD_HANDOFF_CHAIN_MAX_THREADS),
  links: z.array(threadHandoffChainLinkSchema),
});
export type ThreadHandoffChainResult = z.infer<typeof threadHandoffChainResultSchema>;
