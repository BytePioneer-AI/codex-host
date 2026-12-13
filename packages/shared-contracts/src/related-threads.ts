import { z } from "zod";
export {
  RELATED_THREADS_CHANGED_EVENT,
  RELATED_THREADS_CREATE_METHOD,
  RELATED_THREADS_FOLLOW_METHOD,
  RELATED_THREADS_HOST_READ_METHOD,
  RELATED_THREADS_LIST_METHOD,
  RELATED_THREADS_PROMPT_METHOD,
  RELATED_THREADS_READ_METHOD,
  RELATED_THREAD_HIDDEN_ERROR_CODE,
  RELATED_THREAD_IMAGE_PATH,
} from "./web-constants.js";

export const relatedThreadBodyUnavailableReasonSchema = z.enum([
  "cold-read-unsupported",
  "unknown-inherited-boundary",
]);
export type RelatedThreadBodyUnavailableReason = z.infer<
  typeof relatedThreadBodyUnavailableReasonSchema
>;

export const relatedThreadKindSchema = z.enum(["subagent", "sidechat"]);
export type RelatedThreadKind = z.infer<typeof relatedThreadKindSchema>;

export const relatedThreadsChangedEventSchema = z.object({
  parentId: z.string().min(1).optional(),
  kind: relatedThreadKindSchema.optional(),
  childId: z.string().min(1).optional(),
});
export type RelatedThreadsChangedEvent = z.infer<typeof relatedThreadsChangedEventSchema>;

export const relatedThreadStatusSchema = z.enum([
  "running",
  "completed",
  "failed",
  "interrupted",
  "idle",
  "notLoaded",
  "unknown",
]);
export type RelatedThreadStatus = z.infer<typeof relatedThreadStatusSchema>;

export const relatedThreadTargetSchema = z.object({
  hostId: z.string().min(1),
  parentId: z.string().min(1),
  childId: z.string().min(1),
  kind: relatedThreadKindSchema,
});
export type RelatedThreadTarget = z.infer<typeof relatedThreadTargetSchema>;

export const relatedThreadSummarySchema = z.object({
  hostId: z.string().min(1),
  parentId: z.string().min(1),
  childId: z.string().min(1),
  kind: relatedThreadKindSchema,
  title: z.string(),
  harnessId: z.string().min(1),
  harnessName: z.string().min(1),
  status: relatedThreadStatusSchema,
  updatedAt: z.number().finite(),
  createdAt: z.number().finite().optional(),
  archived: z.boolean().optional(),
  ephemeral: z.boolean().optional(),
  model: z.string().nullable().optional(),
  reasoningEffort: z.string().nullable().optional(),
  agentNickname: z.string().nullable().optional(),
  agentRole: z.string().nullable().optional(),
  sourceKind: z.string().nullable().optional(),
});
export type RelatedThreadSummary = z.infer<typeof relatedThreadSummarySchema>;

export const relatedThreadListRequestSchema = z.object({
  hostId: z.string().min(1),
  parentId: z.string().min(1),
  kind: relatedThreadKindSchema,
  cursor: z.string().nullable().optional(),
  limit: z.number().int().min(1).max(50).optional(),
  includeArchived: z.boolean().optional(),
});
export type RelatedThreadListRequest = z.infer<typeof relatedThreadListRequestSchema>;

export const relatedThreadListResponseSchema = z.object({
  hostId: z.string().min(1),
  parentId: z.string().min(1),
  kind: relatedThreadKindSchema,
  epoch: z.string().nullable(),
  items: z.array(relatedThreadSummarySchema),
  nextCursor: z.string().nullable(),
});
export type RelatedThreadListResponse = z.infer<typeof relatedThreadListResponseSchema>;

export const relatedThreadCollabAgentStateSchema = z.object({
  status: z.string(),
  message: z.string().nullable(),
});
export type RelatedThreadCollabAgentState = z.infer<typeof relatedThreadCollabAgentStateSchema>;

export const relatedThreadCollabItemSchema = z.object({
  type: z.literal("collabAgentToolCall"),
  itemId: z.string(),
  tool: z.string(),
  status: z.string(),
  senderThreadId: z.string(),
  receiverThreadIds: z.array(z.string()),
  prompt: z.string().nullable(),
  model: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
  agentsStates: z.record(z.string(), relatedThreadCollabAgentStateSchema),
});
export type RelatedThreadCollabItem = z.infer<typeof relatedThreadCollabItemSchema>;

export const relatedThreadImageSchema = z.object({
  url: z.string().min(1).optional(),
  name: z.string().min(1),
  available: z.boolean(),
});
export type RelatedThreadImage = z.infer<typeof relatedThreadImageSchema>;

export const relatedThreadItemSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("userMessage"),
    itemId: z.string(),
    text: z.string(),
    images: z.array(relatedThreadImageSchema).optional(),
    files: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("agentMessage"),
    itemId: z.string(),
    text: z.string(),
    phase: z.enum(["commentary", "final_answer", "final"]).optional(),
  }),
  z.object({
    type: z.literal("imageView"),
    itemId: z.string(),
    image: relatedThreadImageSchema,
  }),
  z.object({
    type: z.literal("reasoning"),
    itemId: z.string(),
    text: z.string(),
  }),
  z.object({
    type: z.literal("commandExecution"),
    itemId: z.string(),
    command: z.string(),
    cwd: z.string(),
    output: z.string(),
    exitCode: z.number().nullable(),
    status: z.string(),
  }),
  z.object({
    type: z.literal("toolExecution"),
    itemId: z.string(),
    toolName: z.string(),
    namespace: z.string().optional(),
    argumentsSummary: z.string().optional(),
    outputText: z.string().optional(),
    status: z.string(),
  }),
  z.object({
    type: z.literal("fileChange"),
    itemId: z.string(),
    paths: z.array(z.string()),
    status: z.string(),
  }),
  relatedThreadCollabItemSchema,
  z.object({
    type: z.literal("contextCompaction"),
    itemId: z.string(),
  }),
]);
export type RelatedThreadItem = z.infer<typeof relatedThreadItemSchema>;

export const relatedThreadProjectedImageLocationSchema = z.object({
  itemId: z.string(),
  index: z.number().int().min(0).optional(),
});
export type RelatedThreadProjectedImageLocation = z.infer<
  typeof relatedThreadProjectedImageLocationSchema
>;

export const relatedThreadProjectedTurnSchema = z.object({
  events: z.array(z.unknown()),
  turnTime: z
    .object({
      start: z.number().nullable(),
      end: z.number().nullable(),
    })
    .optional(),
  turnChanges: z.array(z.unknown()).optional(),
  images: z.record(z.string(), relatedThreadImageSchema).optional(),
  imageLocations: z.record(z.string(), relatedThreadProjectedImageLocationSchema).optional(),
});
export type RelatedThreadProjectedTurn = z.infer<typeof relatedThreadProjectedTurnSchema>;

export const relatedThreadTurnSchema = z.object({
  id: z.string(),
  status: z.string(),
  startedAt: z.number().finite().optional(),
  completedAt: z.number().finite().optional(),
  errorMessage: z.string().nullable().optional(),
  items: z.array(relatedThreadItemSchema),
  projected: relatedThreadProjectedTurnSchema.optional(),
});
export type RelatedThreadTurn = z.infer<typeof relatedThreadTurnSchema>;

export const relatedThreadReadRequestSchema = z.union([
  z.object({
    hostId: z.string().min(1),
    parentId: z.string().min(1),
    childId: z.string().min(1),
    kind: relatedThreadKindSchema,
    cursor: z.string().nullable().optional(),
    limit: z.number().int().min(1).max(20).optional(),
    probe: z.literal(false).optional(),
  }),
  z.object({
    hostId: z.string().min(1),
    childId: z.string().min(1),
    probe: z.literal(true),
  }),
]);
export type RelatedThreadReadRequest = z.infer<typeof relatedThreadReadRequestSchema>;

export const relatedThreadReadResponseSchema = z.object({
  hostId: z.string().min(1),
  parentId: z.string().min(1),
  childId: z.string().min(1),
  kind: relatedThreadKindSchema,
  epoch: z.string().nullable(),
  summary: relatedThreadSummarySchema,
  turns: z.array(relatedThreadTurnSchema),
  nextCursor: z.string().nullable(),
  hasOlder: z.boolean(),
  liveSupported: z.boolean(),
  bodyUnavailableReason: relatedThreadBodyUnavailableReasonSchema.optional(),
});
export type RelatedThreadReadResponse = z.infer<typeof relatedThreadReadResponseSchema>;

export const relatedThreadProbeResponseSchema = z.union([
  z.object({
    hidden: z.literal(false),
  }),
  z.object({
    hidden: z.literal(true),
    viewable: z.literal(true),
    target: relatedThreadTargetSchema,
    summary: relatedThreadSummarySchema,
  }),
  z.object({
    hidden: z.literal(true),
    viewable: z.literal(false),
    reason: z.string(),
  }),
]);
export type RelatedThreadProbeResponse = z.infer<typeof relatedThreadProbeResponseSchema>;

// Native thread/read can omit the boolean and signal archive state via its rollout path.
export function isArchivedOfficialThread(thread: { archived?: unknown; path?: unknown }): boolean {
  if (typeof thread.archived === "boolean") return thread.archived;
  return (
    typeof thread.path === "string" &&
    /(?:^|[\\/])archived_sessions[\\/][^\\/]+(?:[\\/][^\\/]+)*$/u.test(thread.path)
  );
}

export const relatedThreadHostReadParamsSchema = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("verifyExternalRelation"),
    parentId: z.string().min(1),
    childId: z.string().min(1),
    kind: relatedThreadKindSchema,
  }),
  z.object({
    mode: z.literal("readHistory"),
    parentId: z.string().min(1),
    childId: z.string().min(1),
    kind: relatedThreadKindSchema,
    cursor: z.unknown().optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
]);
export type RelatedThreadHostReadParams = z.infer<typeof relatedThreadHostReadParamsSchema>;

export const relatedThreadHostReadResultSchema = z.union([
  z.object({
    mode: z.literal("verifyExternalRelation"),
    owner: z.enum(["codex", "external"]),
    verified: z.boolean(),
    reason: z.string().optional(),
    harnessId: z.string().optional(),
    inheritedBoundaryKnown: z.boolean().optional(),
  }),
  z.object({
    mode: z.literal("readHistory"),
    owner: z.enum(["codex", "external"]),
    bodyAvailable: z.boolean(),
    reason: relatedThreadBodyUnavailableReasonSchema.optional(),
    data: z.array(z.unknown()),
    nextCursor: z.unknown().nullable(),
  }),
]);
export type RelatedThreadHostReadResult = z.infer<typeof relatedThreadHostReadResultSchema>;

export const relatedThreadCreateRequestSchema = z.object({
  hostId: z.string().min(1),
  parentId: z.string().min(1),
  kind: z.literal("sidechat"),
  /** Temporary Side Chats last only for the current Web session; the default stays attached to the source. */
  ephemeral: z.boolean().optional(),
});
export type RelatedThreadCreateRequest = z.infer<typeof relatedThreadCreateRequestSchema>;

export const relatedThreadCreateResponseSchema = z.object({
  target: relatedThreadTargetSchema,
  summary: relatedThreadSummarySchema,
  ephemeral: z.boolean(),
});
export type RelatedThreadCreateResponse = z.infer<typeof relatedThreadCreateResponseSchema>;

export const relatedThreadPromptRequestSchema = z.object({
  hostId: z.string().min(1),
  parentId: z.string().min(1),
  childId: z.string().min(1),
  kind: z.literal("sidechat"),
  text: z.string().trim().min(1).max(32_768),
  clientUserMessageId: z.string().min(1).max(128).optional(),
});
export type RelatedThreadPromptRequest = z.infer<typeof relatedThreadPromptRequestSchema>;

export const relatedThreadPromptResponseSchema = z.object({
  accepted: z.literal(true),
  turnId: z.string().min(1).optional(),
});
export type RelatedThreadPromptResponse = z.infer<typeof relatedThreadPromptResponseSchema>;

export const relatedThreadFollowRequestSchema = z.object({
  hostId: z.string().min(1),
  parentId: z.string().min(1),
  childId: z.string().min(1),
  kind: relatedThreadKindSchema,
  limit: z.number().int().min(1).max(20).optional(),
});
export type RelatedThreadFollowRequest = z.infer<typeof relatedThreadFollowRequestSchema>;

export const relatedThreadFollowFrameSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("snapshot"),
    epoch: z.string().nullable(),
    summary: relatedThreadSummarySchema,
    turns: z.array(relatedThreadTurnSchema),
    nextCursor: z.string().nullable(),
    hasOlder: z.boolean(),
    liveSupported: z.boolean(),
    bodyUnavailableReason: relatedThreadBodyUnavailableReasonSchema.optional(),
  }),
  z.object({
    type: z.literal("status"),
    state: z.enum(["online", "reconnecting", "unavailable"]),
    reason: z.string().optional(),
  }),
  z.object({
    type: z.literal("unavailable"),
    code: z.string(),
    message: z.string(),
  }),
]);
export type RelatedThreadFollowFrame = z.infer<typeof relatedThreadFollowFrameSchema>;
