import { z } from "zod";
import { roleSlugSchema } from "./agent-role.js";
import {
  groupMemberHandleSchema,
  groupMemberIdSchema,
  groupRoomIdSchema,
  groupRoomSchema,
  groupUtf8ByteLength,
} from "./group-chat.js";

export const GROUP_MEMORY_ITEM_MAX_SUMMARY_LENGTH = 280;
export const GROUP_MEMORY_ITEM_MAX_DETAIL_BYTES = 8 * 1_024;
export const GROUP_MEMORY_ITEM_MAX_TAGS = 8;
export const GROUP_MEMORY_ITEM_MAX_TAG_LENGTH = 48;
export const GROUP_MEMORY_ITEM_MAX_NOTE_LENGTH = 280;
export const GROUP_MEMORY_MAX_ITEMS = 500;
export const GROUP_MEMORY_HISTORY_MAX_ENTRIES = 50;
export const GROUP_REFLECT_DEFAULT_MESSAGE_THRESHOLD = 24;
export const GROUP_REFLECT_MAX_FOCUS_LENGTH = 500;

const nonnegativeInteger = z.int().nonnegative();
const positiveInteger = z.int().positive();
const nonblankString = z.string().refine((value) => value.trim().length > 0);
const timestamp = z.iso.datetime();
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/u);

export const groupMemoryItemIdSchema = z.string().regex(/^[A-Z]{2,6}-[0-9]{3,6}$/u);
export const groupMemoryItemKindSchema = z.enum([
  "rule",
  "decision",
  "correction",
  "error",
  "pattern",
  "state",
]);
export const groupMemoryItemStatusSchema = z.enum([
  "candidate",
  "verified",
  "pinned",
  "superseded",
  "archived",
]);
export const groupMemoryReinforceSignalSchema = z.enum(["helpful", "harmful"]);
export const groupMemoryPromotionTargetSchema = z.enum(["project_doc", "skill", "role"]);
export const groupMemoryPromotionSkillScopeSchema = z.enum(["project", "global"]);
export const groupMemorySkillSlugSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u);
export const groupMemoryTagSchema = nonblankString.max(GROUP_MEMORY_ITEM_MAX_TAG_LENGTH);

const detailTextSchema = z
  .string()
  .refine(
    (value) => groupUtf8ByteLength(value) <= GROUP_MEMORY_ITEM_MAX_DETAIL_BYTES,
    `Memory item detail must be at most ${GROUP_MEMORY_ITEM_MAX_DETAIL_BYTES} UTF-8 bytes`,
  );

export const groupMemoryPromotionRecordSchema = z.object({
  target: groupMemoryPromotionTargetSchema,
  ref: nonblankString.max(1024),
  at: timestamp,
  planHash: sha256Schema.optional(),
});

export const groupMemoryItemSchema = z.object({
  id: groupMemoryItemIdSchema,
  kind: groupMemoryItemKindSchema,
  status: groupMemoryItemStatusSchema,
  summary: nonblankString.max(GROUP_MEMORY_ITEM_MAX_SUMMARY_LENGTH),
  detail: detailTextSchema.optional(),
  tags: z.array(groupMemoryTagSchema).max(GROUP_MEMORY_ITEM_MAX_TAGS).default([]),
  helpfulCount: nonnegativeInteger.default(0),
  harmfulCount: nonnegativeInteger.default(0),
  flaggedHarmful: z.boolean().optional(),
  lastReinforcedAt: timestamp.optional(),
  lastReinforceNote: z.string().max(GROUP_MEMORY_ITEM_MAX_NOTE_LENGTH).optional(),
  authorType: z.enum(["user", "agent", "consolidated"]),
  authorMemberId: groupMemberIdSchema.optional(),
  authorName: z.string().max(128).optional(),
  sourceSeqs: z.array(positiveInteger).max(32).optional(),
  relatedIds: z.array(groupMemoryItemIdSchema).max(32).optional(),
  supersedes: z.array(groupMemoryItemIdSchema).max(16).optional(),
  supersededBy: groupMemoryItemIdSchema.optional(),
  promotedTo: z.array(groupMemoryPromotionRecordSchema).max(32).optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
});

export const groupMemoryScoredItemSchema = z.object({
  item: groupMemoryItemSchema,
  salience: z.number(),
  decayed: z.boolean(),
  promotionCandidate: z.boolean(),
  effectiveActive: z.boolean(),
});

export const groupMemoryStoreStateSchema = z.object({
  version: nonnegativeInteger.default(0),
  nextSequence: positiveInteger.default(1),
  lastConsolidatedSeq: nonnegativeInteger.default(0),
  lastConsolidatedAt: timestamp.optional(),
  items: z.array(groupMemoryItemSchema).max(GROUP_MEMORY_MAX_ITEMS).default([]),
  updatedAt: timestamp,
});

export const groupMemoryHistoryActionSchema = z.enum([
  "update_notes",
  "add_item",
  "update_item",
  "reinforce_item",
  "supersede_item",
  "archive_item",
  "restore_item",
  "pin_item",
  "unpin_item",
  "consolidate",
  "promote_apply",
  "rollback",
]);

export const groupMemorySnapshotSchema = z.object({
  notes: z.string(),
  itemsState: groupMemoryStoreStateSchema,
});

export const groupMemoryHistoryEntrySchema = z.object({
  version: nonnegativeInteger,
  action: groupMemoryHistoryActionSchema,
  summary: z.string().max(400),
  actorType: z.enum(["user", "agent", "system"]),
  actorMemberId: groupMemberIdSchema.optional(),
  actorName: z.string().max(128).optional(),
  itemIds: z.array(groupMemoryItemIdSchema).max(64).optional(),
  createdAt: timestamp,
  snapshot: groupMemorySnapshotSchema,
});

export const groupMemoryHistorySummarySchema = groupMemoryHistoryEntrySchema.omit({
  snapshot: true,
});

export const GROUPS_MEMORY_ITEMS_LIST_METHOD = "codexhost/groups/memory/items/list";
export const GROUPS_MEMORY_ITEM_GET_METHOD = "codexhost/groups/memory/items/get";
export const GROUPS_MEMORY_ITEM_ADD_METHOD = "codexhost/groups/memory/items/add";
export const GROUPS_MEMORY_ITEM_REINFORCE_METHOD = "codexhost/groups/memory/items/reinforce";
export const GROUPS_MEMORY_ITEM_TRANSITION_METHOD = "codexhost/groups/memory/items/transition";
export const GROUPS_MEMORY_CONSOLIDATE_METHOD = "codexhost/groups/memory/consolidate";
export const GROUPS_MEMORY_HISTORY_METHOD = "codexhost/groups/memory/history";
export const GROUPS_MEMORY_ROLLBACK_METHOD = "codexhost/groups/memory/rollback";
export const GROUPS_REFLECT_METHOD = "codexhost/groups/reflect";
export const GROUPS_MEMORY_PROMOTE_PLAN_METHOD = "codexhost/groups/memory/promote/plan";
export const GROUPS_MEMORY_PROMOTE_APPLY_METHOD = "codexhost/groups/memory/promote/apply";

const roomIdentity = { roomId: groupRoomIdSchema };

export const groupsMemoryItemsListParamsSchema = z.strictObject({
  ...roomIdentity,
  kind: groupMemoryItemKindSchema.optional(),
  status: groupMemoryItemStatusSchema.optional(),
  includeInactive: z.boolean().optional(),
  promotionCandidatesOnly: z.boolean().optional(),
});

export const groupsMemoryItemsListResultSchema = z.object({
  ...roomIdentity,
  memoryVersion: nonnegativeInteger,
  lastConsolidatedSeq: nonnegativeInteger,
  unconsolidatedMessages: nonnegativeInteger,
  totalCount: nonnegativeInteger,
  items: z.array(groupMemoryScoredItemSchema),
});

export const groupsMemoryItemGetParamsSchema = z.strictObject({
  ...roomIdentity,
  itemId: groupMemoryItemIdSchema,
});

export const groupsMemoryItemGetResultSchema = z.object({
  ...roomIdentity,
  memoryVersion: nonnegativeInteger,
  scored: groupMemoryScoredItemSchema,
  relatedItems: z.array(groupMemoryItemSchema),
});

export const groupsMemoryItemAddParamsSchema = z.strictObject({
  ...roomIdentity,
  kind: groupMemoryItemKindSchema,
  summary: nonblankString.max(GROUP_MEMORY_ITEM_MAX_SUMMARY_LENGTH),
  detail: detailTextSchema.optional(),
  tags: z.array(groupMemoryTagSchema).max(GROUP_MEMORY_ITEM_MAX_TAGS).optional(),
  sourceSeqs: z.array(positiveInteger).max(32).optional(),
  relatedIds: z.array(groupMemoryItemIdSchema).max(32).optional(),
  supersedes: z.array(groupMemoryItemIdSchema).max(16).optional(),
  pin: z.boolean().optional(),
});

export const groupsMemoryItemAddResultSchema = z.object({
  room: groupRoomSchema,
  memoryVersion: nonnegativeInteger,
  scored: groupMemoryScoredItemSchema,
  supersededIds: z.array(groupMemoryItemIdSchema),
});

export const groupsMemoryItemReinforceParamsSchema = z.strictObject({
  ...roomIdentity,
  itemId: groupMemoryItemIdSchema,
  signal: groupMemoryReinforceSignalSchema,
  note: z.string().max(GROUP_MEMORY_ITEM_MAX_NOTE_LENGTH).optional(),
});

export const groupsMemoryItemReinforceResultSchema = z.object({
  room: groupRoomSchema,
  memoryVersion: nonnegativeInteger,
  scored: groupMemoryScoredItemSchema,
});

export const groupMemoryTransitionActionSchema = z.enum([
  "supersede",
  "archive",
  "restore",
  "pin",
  "unpin",
  "update",
]);

export const groupsMemoryItemTransitionParamsSchema = z
  .strictObject({
    ...roomIdentity,
    itemId: groupMemoryItemIdSchema,
    action: groupMemoryTransitionActionSchema,
    supersededById: groupMemoryItemIdSchema.optional(),
    summary: nonblankString.max(GROUP_MEMORY_ITEM_MAX_SUMMARY_LENGTH).optional(),
    detail: detailTextSchema.nullable().optional(),
    tags: z.array(groupMemoryTagSchema).max(GROUP_MEMORY_ITEM_MAX_TAGS).optional(),
    note: z.string().max(GROUP_MEMORY_ITEM_MAX_NOTE_LENGTH).optional(),
  })
  .superRefine((value, context) => {
    if (value.action === "supersede" && value.supersededById === undefined) {
      context.addIssue({
        code: "custom",
        path: ["supersededById"],
        message: "supersededById is required when action is supersede",
      });
    }
    if (value.action === "supersede" && value.supersededById === value.itemId) {
      context.addIssue({
        code: "custom",
        path: ["supersededById"],
        message: "An item cannot supersede itself",
      });
    }
    if (
      value.action === "update" &&
      value.summary === undefined &&
      value.detail === undefined &&
      value.tags === undefined
    ) {
      context.addIssue({
        code: "custom",
        path: ["action"],
        message: "update requires at least one of summary, detail, or tags",
      });
    }
  });

export const groupsMemoryItemTransitionResultSchema = z.object({
  room: groupRoomSchema,
  memoryVersion: nonnegativeInteger,
  scored: groupMemoryScoredItemSchema,
});

export const groupsMemoryConsolidateParamsSchema = z.strictObject({
  ...roomIdentity,
  throughSeq: nonnegativeInteger.optional(),
  archiveIds: z.array(groupMemoryItemIdSchema).max(100).optional(),
  note: z.string().max(GROUP_MEMORY_ITEM_MAX_NOTE_LENGTH).optional(),
});

export const groupsMemoryConsolidateResultSchema = z.object({
  room: groupRoomSchema,
  memoryVersion: nonnegativeInteger,
  lastConsolidatedSeq: nonnegativeInteger,
  archivedIds: z.array(groupMemoryItemIdSchema),
  promotionCandidateIds: z.array(groupMemoryItemIdSchema),
});

export const groupsMemoryHistoryParamsSchema = z.strictObject({
  ...roomIdentity,
  limit: positiveInteger.max(GROUP_MEMORY_HISTORY_MAX_ENTRIES).optional(),
});

export const groupsMemoryHistoryResultSchema = z.object({
  ...roomIdentity,
  memoryVersion: nonnegativeInteger,
  entries: z.array(groupMemoryHistorySummarySchema),
});

export const groupsMemoryRollbackParamsSchema = z
  .strictObject({
    ...roomIdentity,
    targetVersion: nonnegativeInteger.optional(),
    steps: positiveInteger.max(GROUP_MEMORY_HISTORY_MAX_ENTRIES).optional(),
  })
  .refine(
    (value) => (value.targetVersion !== undefined) !== (value.steps !== undefined),
    "Provide exactly one of targetVersion or steps",
  );

export const groupsMemoryRollbackResultSchema = z.object({
  room: groupRoomSchema,
  memoryVersion: nonnegativeInteger,
  restoredFromVersion: nonnegativeInteger,
  activeItemCount: nonnegativeInteger,
});

export const groupsReflectParamsSchema = z
  .strictObject({
    ...roomIdentity,
    memberId: groupMemberIdSchema.optional(),
    memberHandle: groupMemberHandleSchema.optional(),
    fromSeq: positiveInteger.optional(),
    focus: z.string().max(GROUP_REFLECT_MAX_FOCUS_LENGTH).optional(),
  })
  .refine(
    (value) => !(value.memberId !== undefined && value.memberHandle !== undefined),
    "Provide at most one of memberId or memberHandle",
  );

export const groupsReflectResultSchema = z.object({
  room: groupRoomSchema,
  curatorMemberId: groupMemberIdSchema,
  curatorDisplayName: nonblankString,
  fromSeq: positiveInteger,
  toSeq: nonnegativeInteger,
  messageCount: nonnegativeInteger,
  activeItemCount: nonnegativeInteger,
  flaggedHarmfulCount: nonnegativeInteger,
  promotionCandidateCount: nonnegativeInteger,
  queued: z.boolean(),
});

const promotionTargetFields = {
  ...roomIdentity,
  itemId: groupMemoryItemIdSchema,
  target: groupMemoryPromotionTargetSchema,
  doc: nonblankString.max(256).optional(),
  skillSlug: groupMemorySkillSlugSchema.optional(),
  scope: groupMemoryPromotionSkillScopeSchema.optional(),
  roleSlug: roleSlugSchema.optional(),
  section: nonblankString.max(120).optional(),
};

function refinePromotionTarget(
  value: {
    target: z.infer<typeof groupMemoryPromotionTargetSchema>;
    skillSlug?: string | undefined;
    roleSlug?: string | undefined;
  },
  context: z.RefinementCtx,
): void {
  if (value.target === "skill" && value.skillSlug === undefined) {
    context.addIssue({
      code: "custom",
      path: ["skillSlug"],
      message: "skillSlug is required when promoting to a skill",
    });
  }
  if (value.target === "role" && value.roleSlug === undefined) {
    context.addIssue({
      code: "custom",
      path: ["roleSlug"],
      message: "roleSlug is required when promoting to a role",
    });
  }
}

export const groupsMemoryPromotePlanParamsSchema = z
  .strictObject(promotionTargetFields)
  .superRefine(refinePromotionTarget);

export const groupsMemoryPromotePlanResultSchema = z.object({
  ...roomIdentity,
  itemId: groupMemoryItemIdSchema,
  target: groupMemoryPromotionTargetSchema,
  targetRef: nonblankString,
  targetPath: nonblankString,
  exists: z.boolean(),
  alreadyPromoted: z.boolean(),
  planHash: sha256Schema,
  diff: z.string(),
  appendedBlock: z.string(),
});

export const groupsMemoryPromoteApplyParamsSchema = z
  .strictObject({
    ...promotionTargetFields,
    confirmHash: sha256Schema,
  })
  .superRefine(refinePromotionTarget);

export const groupsMemoryPromoteApplyResultSchema = z.object({
  room: groupRoomSchema,
  memoryVersion: nonnegativeInteger,
  itemId: groupMemoryItemIdSchema,
  target: groupMemoryPromotionTargetSchema,
  targetRef: nonblankString,
  targetPath: nonblankString,
  planHash: sha256Schema,
  applied: z.boolean(),
  item: groupMemoryItemSchema,
});

export type GroupMemoryItemId = z.infer<typeof groupMemoryItemIdSchema>;
export type GroupMemoryItemKind = z.infer<typeof groupMemoryItemKindSchema>;
export type GroupMemoryItemStatus = z.infer<typeof groupMemoryItemStatusSchema>;
export type GroupMemoryReinforceSignal = z.infer<typeof groupMemoryReinforceSignalSchema>;
export type GroupMemoryPromotionTarget = z.infer<typeof groupMemoryPromotionTargetSchema>;
export type GroupMemoryPromotionSkillScope = z.infer<typeof groupMemoryPromotionSkillScopeSchema>;
export type GroupMemoryPromotionRecord = z.infer<typeof groupMemoryPromotionRecordSchema>;
export type GroupMemoryItem = z.infer<typeof groupMemoryItemSchema>;
export type GroupMemoryScoredItem = z.infer<typeof groupMemoryScoredItemSchema>;
export type GroupMemoryStoreState = z.infer<typeof groupMemoryStoreStateSchema>;
export type GroupMemoryHistoryAction = z.infer<typeof groupMemoryHistoryActionSchema>;
export type GroupMemorySnapshot = z.infer<typeof groupMemorySnapshotSchema>;
export type GroupMemoryHistoryEntry = z.infer<typeof groupMemoryHistoryEntrySchema>;
export type GroupMemoryHistorySummary = z.infer<typeof groupMemoryHistorySummarySchema>;
export type GroupsMemoryItemsListParams = z.infer<typeof groupsMemoryItemsListParamsSchema>;
export type GroupsMemoryItemsListResult = z.infer<typeof groupsMemoryItemsListResultSchema>;
export type GroupsMemoryItemGetParams = z.infer<typeof groupsMemoryItemGetParamsSchema>;
export type GroupsMemoryItemGetResult = z.infer<typeof groupsMemoryItemGetResultSchema>;
export type GroupsMemoryItemAddParams = z.infer<typeof groupsMemoryItemAddParamsSchema>;
export type GroupsMemoryItemAddResult = z.infer<typeof groupsMemoryItemAddResultSchema>;
export type GroupsMemoryItemReinforceParams = z.infer<typeof groupsMemoryItemReinforceParamsSchema>;
export type GroupsMemoryItemReinforceResult = z.infer<typeof groupsMemoryItemReinforceResultSchema>;
export type GroupMemoryTransitionAction = z.infer<typeof groupMemoryTransitionActionSchema>;
export type GroupsMemoryItemTransitionParams = z.infer<
  typeof groupsMemoryItemTransitionParamsSchema
>;
export type GroupsMemoryItemTransitionResult = z.infer<
  typeof groupsMemoryItemTransitionResultSchema
>;
export type GroupsMemoryConsolidateParams = z.infer<typeof groupsMemoryConsolidateParamsSchema>;
export type GroupsMemoryConsolidateResult = z.infer<typeof groupsMemoryConsolidateResultSchema>;
export type GroupsMemoryHistoryParams = z.infer<typeof groupsMemoryHistoryParamsSchema>;
export type GroupsMemoryHistoryResult = z.infer<typeof groupsMemoryHistoryResultSchema>;
export type GroupsMemoryRollbackParams = z.infer<typeof groupsMemoryRollbackParamsSchema>;
export type GroupsMemoryRollbackResult = z.infer<typeof groupsMemoryRollbackResultSchema>;
export type GroupsReflectParams = z.infer<typeof groupsReflectParamsSchema>;
export type GroupsReflectResult = z.infer<typeof groupsReflectResultSchema>;
export type GroupsMemoryPromotePlanParams = z.infer<typeof groupsMemoryPromotePlanParamsSchema>;
export type GroupsMemoryPromotePlanResult = z.infer<typeof groupsMemoryPromotePlanResultSchema>;
export type GroupsMemoryPromoteApplyParams = z.infer<typeof groupsMemoryPromoteApplyParamsSchema>;
export type GroupsMemoryPromoteApplyResult = z.infer<typeof groupsMemoryPromoteApplyResultSchema>;
