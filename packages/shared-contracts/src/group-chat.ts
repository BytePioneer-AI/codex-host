import { z } from "zod";
import { roleModelSchema, roleSlugSchema, threadRoleSnapshotSchema } from "./agent-role.js";
import { clientInteractionSchema } from "./client-channel.js";
import {
  BUILTIN_GROUP_AVATAR_IDS,
  DEFAULT_GROUP_MAX_AGENT_HOPS,
  GROUP_AVATAR_FILENAME_PATTERN,
  GROUP_ATTACHMENT_ID_MAX_LENGTH,
  GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH,
  GROUP_MESSAGE_MAX_ATTACHMENTS,
  GROUP_MEMORY_HARD_MAX_BYTES,
  GROUP_MEMORY_MIN_BYTES,
  GROUP_NOTICE_MAX_LENGTH,
  LEGACY_MAX_GROUP_AGENT_HOPS,
  MAX_GROUP_AGENT_HOPS,
  groupUtf8ByteLength,
  normalizeGroupFormerThreadIds,
  resolveGroupMaxAgentHops,
  resolveGroupRoomAvatar,
} from "./group-chat-pure.js";
import {
  harnessConfigurationStateSchema,
  harnessModelCatalogSchema,
  harnessModelRefSchema,
  harnessPermissionModeScopeSchema,
  harnessResolvedModelLabelSchema,
  harnessThinkingOptionSchema,
} from "./harness-models.js";
import {
  harnessPermissionModeCatalogSchema,
  harnessPermissionModeIdSchema,
} from "./harness-permission-modes.js";
import {
  groupMemberIdSchema,
  groupRoomIdSchema,
  harnessIdSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  remoteGroupRoomIdSchema,
  remotePeerHostIdSchema,
} from "./ids.js";
import { threadTreeNodeSchema } from "./thread-tree-watch.js";
import { threadUsageSnapshotSchema } from "./thread-usage.js";

export {
  BUILTIN_GROUP_AVATAR_IDS,
  BUILTIN_GROUP_AVATAR_OTTER_IDS,
  BUILTIN_GROUP_AVATAR_STUDIO_IDS,
  DEFAULT_GROUP_MAX_AGENT_HOPS,
  GROUP_AVATAR_FILENAME_PATTERN,
  GROUP_ATTACHMENT_FILE_ID_HASH_LENGTH,
  GROUP_ATTACHMENT_FILE_ID_MAX_ENCODED_NAME_LENGTH,
  GROUP_ATTACHMENT_FILE_ID_PREFIX,
  GROUP_ATTACHMENT_ID_MAX_LENGTH,
  GROUP_ATTACHMENT_IMAGE_MAX_PIXELS,
  GROUP_ATTACHMENT_IMAGE_MEDIA_TYPES,
  GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH,
  GROUP_MESSAGE_MAX_ATTACHMENTS,
  GROUP_ATTACHMENT_RPC_MAX_BYTES,
  groupGeneratedImageReply,
  GROUP_CONTEXT_MAX_BYTES,
  GROUP_MEMBER_MENTION_ALL_TARGET,
  GROUP_MEMBER_MENTION_SCHEME,
  GROUP_MEMORY_BYTES_PER_KB,
  GROUP_MEMORY_DEFAULT_KB,
  GROUP_MEMORY_HARD_MAX_BYTES,
  GROUP_MEMORY_MAX_BYTES,
  GROUP_MEMORY_MAX_KB,
  GROUP_MEMORY_MIN_BYTES,
  GROUP_MEMORY_MIN_KB,
  GROUP_NO_REPLY_MARKER,
  GROUP_NOTICE_MAX_LENGTH,
  GROUP_SINGLE_MESSAGE_MAX_BYTES,
  GROUPS_ADD_MEMBER_METHOD,
  GROUPS_CANCEL_WAKE_METHOD,
  GROUPS_STEER_WAKE_METHOD,
  GROUPS_CHANGED_EVENT,
  GROUPS_CREATE_MEMBER_THREAD_METHOD,
  GROUPS_CREATE_METHOD,
  GROUPS_DELETE_METHOD,
  GROUPS_GET_METHOD,
  GROUPS_INSPECT_CWD_METHOD,
  GROUPS_INSPECT_MEMBER_CONFIG_METHOD,
  GROUPS_INSPECT_USAGE_METHOD,
  GROUPS_COMPACT_MEMBER_METHOD,
  GROUPS_LIST_METHOD,
  GROUPS_POST_MESSAGE_METHOD,
  GROUPS_READ_MEMORY_METHOD,
  GROUPS_READ_MESSAGES_METHOD,
  GROUPS_REBIND_MEMBER_METHOD,
  GROUPS_REMOVE_MEMBER_METHOD,
  GROUPS_RESET_MEMBER_METHOD,
  GROUPS_RESET_MEMBERS_METHOD,
  GROUPS_RPC_METHODS,
  GROUPS_STOP_METHOD,
  GROUPS_UPDATE_MEMBER_CONFIG_METHOD,
  GROUPS_UPDATE_MEMBER_METHOD,
  GROUPS_UPDATE_MEMORY_METHOD,
  GROUPS_UPDATE_METHOD,
  GROUPS_UPLOAD_ATTACHMENT_METHOD,
  GROUPS_READ_ATTACHMENT_IMAGE_METHOD,
  GROUPS_OPEN_LOCAL_FILE_METHOD,
  GROUPS_LIST_INTERACTIONS_METHOD,
  GROUPS_RESPOND_INTERACTION_METHOD,
  GROUP_RECORD_INTERACTION_ANSWER_METHOD,
  type GroupsRpcMethod,
  groupMemberThreadKey,
  hasPrivateGroupInput,
  isGroupMessageVisibleToMember,
  isRemoteGroupMember,
  LEGACY_MAX_GROUP_AGENT_HOPS,
  MAX_GROUP_AGENT_HOPS,
  buildGroupFileAttachmentId,
  formatGroupMemberMentionLink,
  formerThreadIdsAfterRebind,
  groupUtf8ByteLength,
  hasGroupNoReplyDirective,
  isBuiltinGroupAvatarId,
  isCustomGroupAvatar,
  isGroupNoReply,
  isGroupRoomAvatar,
  maskGroupMentionCode,
  normalizeGroupFormerThreadIds,
  parseGroupContextMessage,
  resolveGroupMaxAgentHops,
  resolveGroupMemoryMaxBytes,
  resolveGroupRoomAvatar,
  sanitizeGroupAttachmentFilename,
  splitGroupMentionSegments,
  stripGroupMentionLinks,
  type BuiltinGroupAvatar,
  type BuiltinGroupAvatarId,
  type CustomGroupAvatar,
  type GroupMentionSegment,
  type GroupRoomAvatar,
  type ParsedGroupContextEntry,
  type ParsedGroupContextMessage,
  type SanitizeGroupAttachmentFilenameOptions,
} from "./group-chat-pure.js";

export { groupMemberIdSchema, groupRoomIdSchema, remoteGroupRoomIdSchema };
export const groupMemberHandleSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/u);
export const groupUnmentionedPolicySchema = z.enum(["none", "last_speaker", "all"]);
export const groupMemberStatusSchema = z.enum(["active", "muted", "removed"]);
export const builtinGroupAvatarSchema = z.templateLiteral([
  "builtin:",
  z.enum(BUILTIN_GROUP_AVATAR_IDS),
]);
export const customGroupAvatarSchema = z.templateLiteral([
  "custom:",
  z.string().regex(GROUP_AVATAR_FILENAME_PATTERN),
]);
export const groupRoomAvatarSchema = z.union([
  z.literal("mosaic"),
  z.literal("stack"),
  builtinGroupAvatarSchema,
  customGroupAvatarSchema,
]);

const nonnegativeInteger = z.int().nonnegative();
const positiveInteger = z.int().positive();
const maxAgentHopsSchema = nonnegativeInteger.max(MAX_GROUP_AGENT_HOPS);
const memoryMaxBytesSchema = z.int().min(GROUP_MEMORY_MIN_BYTES).max(GROUP_MEMORY_HARD_MAX_BYTES);
const nonblankString = z.string().refine((value) => value.trim().length > 0);
const timestamp = z.iso.datetime();
const optionalMemberEdits = {
  handle: groupMemberHandleSchema.optional(),
  displayName: nonblankString.optional(),
  note: z.string().optional(),
};

export const groupMemberRemoteHostSchema = z.object({
  hostId: remotePeerHostIdSchema,
  displayName: nonblankString,
  state: nonblankString.optional(),
  color: z.string().optional(),
  online: z.boolean().optional(),
  attachments: z.boolean().optional(),
  filePreview: z.boolean().optional(),
  lastError: z.string().optional(),
});

export const groupMemberSchema = z.object({
  memberId: groupMemberIdSchema,
  threadId: hostThreadIdSchema,
  formerThreadIds: z
    .array(hostThreadIdSchema)
    .transform(normalizeGroupFormerThreadIds)
    .default([])
    .optional(),
  hostId: remotePeerHostIdSchema.optional(),
  cwd: nonblankString.optional(),
  /** The seat was created with an explicit per-member cwd or worktree; reset and handoff keep it
   * instead of switching to the room's current defaultCwd. */
  cwdPinned: z.boolean().optional(),
  remote: groupMemberRemoteHostSchema.optional(),
  handle: groupMemberHandleSchema,
  displayName: nonblankString,
  note: z.string().optional(),
  roleSlug: roleSlugSchema.optional(),
  roleSnapshot: threadRoleSnapshotSchema.optional(),
  harnessId: harnessIdSchema,
  status: groupMemberStatusSchema,
  /** Consecutive terminal public failures on this seat, independent of membership. */
  replyFailure: z
    .object({ count: positiveInteger, triggerSeq: positiveInteger.optional() })
    .optional(),
  projectless: z.boolean().optional(),
  showInSidebar: z.boolean().optional(),
  /** The room's creation flow made this member's Thread; absent for members added from
   * existing Threads and for rooms written by older releases (treated as not room-created). */
  threadCreatedByRoom: z.boolean().optional(),
  joinedAtSeq: nonnegativeInteger,
  lastDeliveredSeq: nonnegativeInteger,
  /** Out-of-order group inputs reserved against replay until a known refusal or the next normal wake. */
  steeredSeqs: z.array(positiveInteger).optional(),
  lastDeliveredPrivate: z.boolean().optional(),
  lastRosterVersion: nonnegativeInteger,
  lastMemoryVersion: nonnegativeInteger.default(0),
  createdAt: timestamp,
});

export const groupProjectlessWorkspaceSchema = z.object({
  workspaceRoot: nonblankString,
  outputDirectory: nonblankString,
});

const groupSteerTargetSchema = z.strictObject({
  memberId: groupMemberIdSchema,
  expectedTurnId: nonblankString.optional(),
});

export const groupPendingWakeSchema = z.object({
  memberId: groupMemberIdSchema,
  triggerSeq: positiveInteger.optional(),
  hop: nonnegativeInteger,
});

export const groupRoomRemoteHostSchema = z.object({
  hostId: nonblankString,
  /** Room-owner peer IDs mapped to directly reachable viewer hosts for explicit navigation. */
  memberHostIds: z
    .record(remotePeerHostIdSchema, z.union([z.literal("local"), remotePeerHostIdSchema]))
    .optional(),
  displayName: nonblankString,
  state: nonblankString.optional(),
  color: z.string().optional(),
  attachments: z.boolean().optional(),
  filePreview: z.boolean().optional(),
  memberSidebarVisibility: z.boolean().optional(),
  sharedMemory: z.boolean().optional(),
  leaderMode: z.boolean().optional(),
  lightweightMode: z.boolean().optional(),
  sharedMemoryMaxBytes: z.boolean().optional(),
  roomAvatar: z.boolean().optional(),
});

const decisionText = z.string().trim().min(1).max(1024);
export const groupAssignmentSchema = z.object({
  sourceSeq: positiveInteger,
  ownerId: groupMemberIdSchema,
  ownerThreadId: hostThreadIdSchema,
  attempt: positiveInteger,
  version: positiveInteger,
  afterSeq: nonnegativeInteger,
  status: z.enum(["assigned", "submitted", "accepted"]),
  evidenceSeq: positiveInteger.optional(),
  turnId: nonblankString.optional(),
  decision: z
    .object({
      question: decisionText,
      answer: decisionText.optional(),
      askedAtVersion: positiveInteger,
    })
    .optional(),
});
export type GroupAssignment = z.infer<typeof groupAssignmentSchema>;

const decisionTarget = {
  roomId: groupRoomIdSchema,
  sourceSeq: positiveInteger,
  expectedVersion: nonnegativeInteger,
};
export const groupDecisionCommandSchema = z.union([
  z.strictObject({
    ...decisionTarget,
    action: z.literal("route"),
    member: z.union([
      z.strictObject({ memberId: groupMemberIdSchema }),
      z.strictObject({ memberHandle: groupMemberHandleSchema }),
      z.strictObject({ memberName: nonblankString }),
    ]),
  }),
  z.strictObject({ ...decisionTarget, action: z.enum(["ask", "answer"]), message: decisionText }),
]);
export type GroupDecisionCommand = z.infer<typeof groupDecisionCommandSchema>;

const groupRoomObjectSchema = z
  .object({
    roomId: groupRoomIdSchema,
    title: nonblankString,
    avatar: z
      .string()
      .transform((value) => resolveGroupRoomAvatar(value))
      .optional(),
    defaultCwd: nonblankString,
    createdByThreadId: hostThreadIdSchema.optional(),
    projectlessWorkspace: groupProjectlessWorkspaceSchema.optional(),
    unmentionedPolicy: groupUnmentionedPolicySchema.default("none"),
    unmentionedMemberId: groupMemberIdSchema.optional(),
    leaderMemberId: groupMemberIdSchema.optional(),
    leaderSyncedDefaultMember: z.boolean().optional(),
    leaderClearedRosterVersion: positiveInteger.optional(),
    lightweightMode: z.boolean().optional(),
    allowAgentMentions: z.boolean().default(true),
    maxAgentHops: maxAgentHopsSchema.default(DEFAULT_GROUP_MAX_AGENT_HOPS),
    relayHopLimit: maxAgentHopsSchema.optional(),
    lastSeq: nonnegativeInteger,
    lastSpeakerMemberId: groupMemberIdSchema.optional(),
    rosterVersion: nonnegativeInteger,
    // Preserve the optional marker in rooms saved by older Hosts.
    formerSeatHistoryVersion: nonnegativeInteger.optional(),
    memoryVersion: nonnegativeInteger.default(0),
    memorySha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional(),
    memoryMaxBytes: memoryMaxBytesSchema.optional(),
    humanEpoch: nonnegativeInteger,
    relayPaused: z.boolean(),
    pinned: z.boolean(),
    createdAt: timestamp,
    updatedAt: timestamp,
    members: z.array(groupMemberSchema),
    assignments: z.array(groupAssignmentSchema).max(100).optional(),
    pendingWakes: z.array(groupPendingWakeSchema).optional(),
    /** Active member Turns available for steering or interruption. Never persisted. */
    steerTargets: z
      .array(groupSteerTargetSchema.required().extend({ private: z.boolean().optional() }))
      .optional(),
    remote: groupRoomRemoteHostSchema.optional(),
  })
  .superRefine(({ members, unmentionedPolicy, unmentionedMemberId }, context) => {
    if (unmentionedMemberId !== undefined && unmentionedPolicy !== "none") {
      context.addIssue({
        code: "custom",
        path: ["unmentionedMemberId"],
        message: 'A default member can only be set when unmentionedPolicy is "none"',
      });
    }
    const handles = new Set<string>();
    for (const [index, { handle, status }] of members.entries()) {
      if (status === "removed") continue;
      if (handles.has(handle)) {
        context.addIssue({
          code: "custom",
          path: ["members", index, "handle"],
          message: "Handle must be unique among non-removed members",
        });
      }
      handles.add(handle);
    }
  });

export const groupRoomSchema = z.preprocess((value) => {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    if (record.unmentionedPolicy === "member" && record.unmentionedMemberId !== undefined) {
      return { ...record, unmentionedPolicy: "none" };
    }
  }
  return value;
}, groupRoomObjectSchema);

export const groupRoomSummarySchema = groupRoomSchema;

export const groupAttachmentSchema = z.object({
  kind: z.enum(["image", "file"]),
  attachmentId: nonblankString.max(GROUP_ATTACHMENT_ID_MAX_LENGTH),
  name: nonblankString.max(256),
  path: nonblankString.max(4096),
  bytes: nonnegativeInteger,
  mediaType: nonblankString.max(128).optional(),
  width: positiveInteger.optional(),
  height: positiveInteger.optional(),
});

export const groupInteractionAnswerItemSchema = z.object({
  prompt: nonblankString.max(1000),
  answers: z.array(nonblankString.max(2000)).max(64),
  skipped: z.boolean().optional(),
});

export const groupInteractionAnswerSchema = z.object({
  memberId: groupMemberIdSchema.optional(),
  memberName: nonblankString.max(128),
  items: z.array(groupInteractionAnswerItemSchema).min(1).max(32),
});

export const groupMessageScheduleSchema = z.object({
  id: nonblankString,
  name: z.string(),
  runId: nonblankString,
  runNumber: positiveInteger,
});

export const groupSystemNoticeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("relay_limit"),
    reason: z.enum(["hop", "budget"]),
    limit: positiveInteger,
    used: nonnegativeInteger.optional(),
    requested: positiveInteger.optional(),
  }),
  z.object({
    kind: z.literal("member_reply_failed"),
    memberName: nonblankString,
    reason: z.string().optional(),
  }),
]);

export const groupMessageSchema = z.object({
  roomId: groupRoomIdSchema,
  seq: positiveInteger,
  messageId: nonblankString,
  senderType: z.enum(["user", "agent", "system"]),
  senderMemberId: groupMemberIdSchema.optional(),
  senderHandle: groupMemberHandleSchema.optional(),
  senderName: z.string().optional(),
  senderThreadId: hostThreadIdSchema.optional(),
  senderHostId: remotePeerHostIdSchema.optional(),
  sourceTurnId: nonblankString.optional(),
  replyToSeq: positiveInteger.optional(),
  triggerSeq: positiveInteger.optional(),
  content: z.string(),
  interactionAnswer: groupInteractionAnswerSchema.optional(),
  attachments: z.array(groupAttachmentSchema).max(GROUP_MESSAGE_MAX_ATTACHMENTS).optional(),
  mentionedMemberIds: z.array(groupMemberIdSchema),
  mentionAll: z.boolean().optional(),
  visibleToMemberIds: z.array(groupMemberIdSchema).optional(),
  /** Members this message was routed to when posted; recorded only in lightweight rooms. */
  recipientMemberIds: z.array(groupMemberIdSchema).optional(),
  hopCount: nonnegativeInteger,
  source: z.literal("direct_turn").optional(),
  durationMs: nonnegativeInteger.optional(),
  schedule: groupMessageScheduleSchema.optional().catch(undefined),
  systemNotice: groupSystemNoticeSchema.optional().catch(undefined),
  uiCardId: z.string().min(1).optional(),
  createdAt: timestamp,
});

const newThreadOptions = {
  ...optionalMemberEdits,
  hostId: remotePeerHostIdSchema.optional(),
  cwd: nonblankString.optional(),
  model: roleModelSchema.optional(),
  thinkingOptionId: harnessThinkingOptionIdSchema.optional(),
  permissionModeId: harnessPermissionModeIdSchema.optional(),
  worktree: z.boolean().optional(),
};

export const groupCreateMemberInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("role"), roleSlug: roleSlugSchema, ...newThreadOptions }),
  z.strictObject({ kind: z.literal("harness"), harnessId: harnessIdSchema, ...newThreadOptions }),
  z.strictObject({
    kind: z.literal("existing"),
    threadId: hostThreadIdSchema,
    hostId: remotePeerHostIdSchema.optional(),
    ...optionalMemberEdits,
    includeRecentHistory: z.boolean().default(true).optional(),
  }),
]);

export const groupCliAutoMemberInputSchema = z.strictObject({
  kind: z.literal("auto"),
  target: nonblankString,
  ...newThreadOptions,
});

export const groupCliMemberInputSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("role"), roleSlug: roleSlugSchema, ...newThreadOptions }),
  z.strictObject({ kind: z.literal("harness"), harnessId: harnessIdSchema, ...newThreadOptions }),
  z.strictObject({
    kind: z.literal("existing"),
    threadId: hostThreadIdSchema,
    hostId: remotePeerHostIdSchema.optional(),
    ...optionalMemberEdits,
    includeRecentHistory: z.boolean().default(true).optional(),
  }),
  groupCliAutoMemberInputSchema,
]);

const roomIdentity = { roomId: groupRoomIdSchema };
const memberIdentity = { ...roomIdentity, memberId: groupMemberIdSchema };
const roomEdits = {
  title: nonblankString.optional(),
  unmentionedPolicy: groupUnmentionedPolicySchema.optional(),
  allowAgentMentions: z.boolean().optional(),
  maxAgentHops: maxAgentHopsSchema.optional(),
  memoryMaxBytes: memoryMaxBytesSchema.optional(),
  lightweightMode: z.boolean().optional(),
};

export const groupsListParamsSchema = z.strictObject({
  includeThreads: z.boolean().optional(),
});
export const groupsListResultSchema = z.object({
  rooms: z.array(groupRoomSchema),
  threads: z.record(hostThreadIdSchema, threadTreeNodeSchema).optional(),
  failedHostIds: z.array(z.string()).optional(),
});
export const groupsGetParamsSchema = z.strictObject({
  ...roomIdentity,
  limit: positiveInteger.optional(),
  beforeSeq: positiveInteger.optional(),
});
export const groupsGetResultSchema = z.object({
  room: groupRoomSchema.nullable(),
  messages: z.array(groupMessageSchema),
  hasMore: z.boolean(),
});
export const groupsCreateParamsSchema = z
  .strictObject({
    ...roomEdits,
    avatar: groupRoomAvatarSchema.optional(),
    defaultCwd: nonblankString.optional(),
    leaderMemberIndex: nonnegativeInteger.optional(),
    /** Omitted: normal leader default. Null: no default wake. Index: fixed recipient. */
    unmentionedMemberIndex: nonnegativeInteger.nullable().optional(),
    members: z.array(groupCreateMemberInputSchema),
  })
  .superRefine(
    ({ leaderMemberIndex, unmentionedMemberIndex, unmentionedPolicy, members }, context) => {
      if (leaderMemberIndex !== undefined && leaderMemberIndex >= members.length) {
        context.addIssue({
          code: "custom",
          path: ["leaderMemberIndex"],
          message: "Leader member index must reference a member in the room",
        });
      }
      if (typeof unmentionedMemberIndex === "number" && unmentionedMemberIndex >= members.length) {
        context.addIssue({
          code: "custom",
          path: ["unmentionedMemberIndex"],
          message: "Default member index must reference a member in the room",
        });
      }
      if (
        unmentionedMemberIndex !== undefined &&
        unmentionedPolicy !== undefined &&
        unmentionedPolicy !== "none"
      ) {
        context.addIssue({
          code: "custom",
          path: ["unmentionedMemberIndex"],
          message: 'An explicit default member requires unmentionedPolicy "none"',
        });
      }
    },
  );
export const groupsCreateResultSchema = z.object({ room: groupRoomSchema });
export const groupsUpdateParamsSchema = z
  .strictObject({
    ...roomIdentity,
    ...roomEdits,
    avatar: groupRoomAvatarSchema.nullable().optional(),
    unmentionedMemberId: groupMemberIdSchema.nullable().optional(),
    leaderMemberId: groupMemberIdSchema.nullable().optional(),
    pinned: z.boolean().optional(),
    relayPaused: z.boolean().optional(),
  })
  .superRefine(({ unmentionedPolicy, unmentionedMemberId }, context) => {
    if (
      unmentionedMemberId !== undefined &&
      unmentionedMemberId !== null &&
      unmentionedPolicy !== undefined &&
      unmentionedPolicy !== "none"
    ) {
      context.addIssue({
        code: "custom",
        path: ["unmentionedMemberId"],
        message: 'A default member can only be set when unmentionedPolicy is "none"',
      });
    }
  });
export const groupsUpdateResultSchema = groupsCreateResultSchema;
export const groupsStopParamsSchema = z.strictObject(roomIdentity);
export const groupsStopResultSchema = z.object({
  room: groupRoomSchema,
  clearedPendingMemberIds: z.array(groupMemberIdSchema),
});
export const groupsSteerWakeParamsSchema = groupSteerTargetSchema.extend({
  ...roomIdentity,
  triggerSeq: positiveInteger,
});
const groupSteerStatusSchema = z.enum(["inserted", "queued", "unconfirmed"]);
export const groupsSteerWakeResultSchema = z.object({
  room: groupRoomSchema,
  steered: z.boolean(),
  status: groupSteerStatusSchema.optional(),
});
export const groupsCancelWakeParamsSchema = z.strictObject({
  ...roomIdentity,
  memberId: groupMemberIdSchema.optional(),
  memberIds: z.array(groupMemberIdSchema).max(200).optional(),
});
export const groupsCancelWakeResultSchema = z.object({
  room: groupRoomSchema,
  clearedPendingMemberIds: z.array(groupMemberIdSchema),
});
export const groupsDeleteParamsSchema = z.strictObject(roomIdentity);
export const groupsDeleteResultSchema = z.object({ deleted: z.boolean() });
export const groupsAddMemberParamsSchema = z.strictObject({
  ...roomIdentity,
  member: groupCreateMemberInputSchema,
});
export const groupsAddMemberResultSchema = z.object({
  room: groupRoomSchema,
  member: groupMemberSchema,
});
export const groupsUpdateMemberParamsSchema = z.strictObject({
  ...memberIdentity,
  ...optionalMemberEdits,
  status: groupMemberStatusSchema.optional(),
  showInSidebar: z.boolean().optional(),
});
export const groupsUpdateMemberResultSchema = groupsAddMemberResultSchema;
export const groupsRemoveMemberParamsSchema = z.strictObject(memberIdentity);
export const groupsRemoveMemberResultSchema = groupsCreateResultSchema;
export const groupsRebindMemberParamsSchema = z.strictObject({
  ...memberIdentity,
  threadId: hostThreadIdSchema,
  hostId: remotePeerHostIdSchema.optional(),
  redeliverFrom: positiveInteger.optional(),
  note: z.string().optional(),
});
const memberTarget = {
  memberId: groupMemberIdSchema.optional(),
  memberHandle: groupMemberHandleSchema.optional(),
};
const exactlyOneMemberTarget = (value: {
  memberId?: string | undefined;
  memberHandle?: string | undefined;
}) => (value.memberId !== undefined) !== (value.memberHandle !== undefined);
export const groupCliRebindMemberParamsSchema = z
  .strictObject({
    ...roomIdentity,
    ...memberTarget,
    threadId: hostThreadIdSchema,
    hostId: remotePeerHostIdSchema.optional(),
    redeliverFrom: positiveInteger.optional(),
    note: z.string().optional(),
  })
  .refine(exactlyOneMemberTarget, "Provide exactly one of memberId or memberHandle");
export const groupsRebindMemberResultSchema = z.object({
  room: groupRoomSchema,
  member: groupMemberSchema,
  previousThreadId: hostThreadIdSchema,
  previousHostId: remotePeerHostIdSchema.optional(),
  awakened: z.boolean(),
});
export const groupsResetMemberParamsSchema = z.strictObject(memberIdentity);
// `group member reset --member @Name` may target a seat by the display name shown in <roster>,
// because the handle is not part of the roster the Leader sees.
const groupCliResetMemberTarget = {
  ...memberTarget,
  memberName: nonblankString.optional(),
};
const exactlyOneGroupCliResetMemberTarget = (value: {
  memberId?: string | undefined;
  memberHandle?: string | undefined;
  memberName?: string | undefined;
}) =>
  [value.memberId, value.memberHandle, value.memberName].filter((target) => target !== undefined)
    .length === 1;
export const groupCliResetMemberParamsSchema = z
  .strictObject({ ...roomIdentity, ...groupCliResetMemberTarget })
  .refine(
    exactlyOneGroupCliResetMemberTarget,
    "Provide exactly one of memberId, memberHandle or memberName",
  );
export const groupsResetMemberResultSchema = z.object({
  room: groupRoomSchema,
  member: groupMemberSchema,
  previousThreadId: hostThreadIdSchema,
});
export const groupsResetMembersParamsSchema = z.strictObject(roomIdentity);
export const groupResetEntrySchema = z.object({
  memberId: groupMemberIdSchema,
  displayName: nonblankString,
});
export const groupsResetMembersResultSchema = z.object({
  room: groupRoomSchema,
  reset: z.array(groupResetEntrySchema),
  skipped: z.array(groupResetEntrySchema.extend({ reason: z.string() })),
  failed: z.array(groupResetEntrySchema.extend({ message: z.string() })),
});
export const groupCliListMemberSchema = z.object({
  memberId: groupMemberIdSchema,
  threadId: hostThreadIdSchema,
  handle: groupMemberHandleSchema,
  displayName: nonblankString,
  status: groupMemberStatusSchema,
  harnessId: harnessIdSchema,
  roleSlug: roleSlugSchema.optional(),
  roleName: nonblankString.optional(),
});
export const groupCliListEntrySchema = z.object({
  roomId: groupRoomIdSchema,
  title: nonblankString,
  memberCount: nonnegativeInteger,
  updatedAt: timestamp,
  member: groupCliListMemberSchema.optional(),
});
export const groupCliListParamsSchema = z.strictObject({
  threadId: hostThreadIdSchema.optional(),
});
export const groupCliListResultSchema = z.object({
  rooms: z.array(groupCliListEntrySchema),
});
export const groupCliCreateParamsSchema = z
  .strictObject({
    ...roomEdits,
    defaultCwd: nonblankString.optional(),
    leaderMemberIndex: nonnegativeInteger.optional(),
    leaderHandle: groupMemberHandleSchema.optional(),
    initialMemory: z
      .string()
      .refine(
        (value) => groupUtf8ByteLength(value) <= GROUP_MEMORY_HARD_MAX_BYTES,
        `Shared room memory must be at most ${GROUP_MEMORY_HARD_MAX_BYTES} UTF-8 bytes`,
      )
      .optional(),
    members: z.array(groupCliMemberInputSchema).min(1, "Provide at least one group member"),
  })
  .superRefine(({ leaderMemberIndex, leaderHandle, members }, context) => {
    if (leaderMemberIndex !== undefined && leaderHandle !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["leaderHandle"],
        message: "Provide at most one of leaderMemberIndex or leaderHandle",
      });
    }
    if (leaderMemberIndex !== undefined && leaderMemberIndex >= members.length) {
      context.addIssue({
        code: "custom",
        path: ["leaderMemberIndex"],
        message: "Leader member index must reference a member in the room",
      });
    }
  });
export const groupCliAddMemberParamsSchema = z.strictObject({
  ...roomIdentity,
  member: groupCliMemberInputSchema,
});
export const groupCliRemoveMemberParamsSchema = z
  .strictObject({ ...roomIdentity, ...groupCliResetMemberTarget })
  .refine(
    exactlyOneGroupCliResetMemberTarget,
    "Provide exactly one of memberId, memberHandle or memberName",
  );
export const groupCliRemoveMemberResultSchema = z.object({
  room: groupRoomSchema,
  member: groupMemberSchema,
});
export const groupCliDeleteParamsSchema = z.strictObject({
  ...roomIdentity,
  archiveThreads: z.boolean().optional(),
});
export const groupCliDeleteSkippedReasonSchema = z.enum([
  "remote",
  "preexisting",
  "shared",
  "busy",
  "already_archived",
  "unsupported",
]);
export const groupCliDeleteSkippedThreadSchema = z.object({
  threadId: hostThreadIdSchema,
  displayName: nonblankString,
  reason: groupCliDeleteSkippedReasonSchema,
});
export const groupCliDeleteFailedThreadSchema = z.object({
  threadId: hostThreadIdSchema,
  displayName: nonblankString,
  message: z.string(),
});
export const groupCliDeleteResultSchema = z.object({
  ...roomIdentity,
  deleted: z.boolean(),
  archivedThreadIds: z.array(hostThreadIdSchema),
  discardedThreadIds: z.array(hostThreadIdSchema),
  skippedThreads: z.array(groupCliDeleteSkippedThreadSchema),
  failedThreads: z.array(groupCliDeleteFailedThreadSchema),
});
export const groupsPostMessageParamsSchema = z
  .strictObject({
    ...roomIdentity,
    content: z.string().max(64_000),
    attachments: z.array(groupAttachmentSchema).max(GROUP_MESSAGE_MAX_ATTACHMENTS).optional(),
    replyToSeq: positiveInteger.optional(),
    replyWake: z.boolean().optional(),
    targetMemberIds: z.array(groupMemberIdSchema).optional(),
    steer: groupSteerTargetSchema.optional(),
    mentionAll: z.boolean().optional(),
    private: z.boolean().optional(),
    notice: z.boolean().optional(),
  })
  .superRefine((value, context) => {
    if (value.notice === true) {
      if (value.content.trim().length === 0) {
        context.addIssue({
          code: "custom",
          path: ["content"],
          message: "Notice content is required",
        });
      }
      if (value.content.length > GROUP_NOTICE_MAX_LENGTH) {
        context.addIssue({
          code: "custom",
          path: ["content"],
          message: `Notice content must be at most ${GROUP_NOTICE_MAX_LENGTH} characters`,
        });
      }
      if (
        (value.targetMemberIds?.length ?? 0) > 0 ||
        value.steer !== undefined ||
        value.mentionAll === true ||
        value.private === true ||
        (value.attachments?.length ?? 0) > 0
      ) {
        context.addIssue({
          code: "custom",
          path: ["notice"],
          message: "System notices cannot be private, target members, or include attachments",
        });
      }
      return;
    }
    if (value.private === true && value.mentionAll === true) {
      context.addIssue({
        code: "custom",
        path: ["private"],
        message: "Private messages cannot mention @all",
      });
    }
    if (value.content.trim().length === 0 && (value.attachments?.length ?? 0) === 0) {
      context.addIssue({
        code: "custom",
        path: ["content"],
        message: "Message content or at least one attachment is required",
      });
    }
  });
export const groupsPostMessageResultSchema = z.object({
  room: groupRoomSchema,
  message: groupMessageSchema,
  awakenedMemberIds: z.array(groupMemberIdSchema),
  steerResults: z
    .array(z.object({ memberId: groupMemberIdSchema, status: groupSteerStatusSchema }))
    .optional(),
});
export const groupsReadMessagesParamsSchema = z.strictObject({
  ...roomIdentity,
  fromSeq: positiveInteger.optional(),
  toSeq: positiveInteger.optional(),
  limit: positiveInteger.optional(),
});
export const groupsReadMessagesResultSchema = z.object({
  ...roomIdentity,
  messages: z.array(groupMessageSchema),
  totalSeq: nonnegativeInteger,
});
export const groupsReadMemoryParamsSchema = z.strictObject(roomIdentity);
export const groupsReadMemoryResultSchema = z.object({
  ...roomIdentity,
  memoryVersion: nonnegativeInteger,
  content: z.string(),
  updatedAt: timestamp,
});
export const groupsUpdateMemoryParamsSchema = z.strictObject({
  ...roomIdentity,
  content: z
    .string()
    .refine(
      (value) => groupUtf8ByteLength(value) <= GROUP_MEMORY_HARD_MAX_BYTES,
      `Shared room memory must be at most ${GROUP_MEMORY_HARD_MAX_BYTES} UTF-8 bytes`,
    ),
  expectedVersion: nonnegativeInteger.optional(),
});
export const groupsUpdateMemoryResultSchema = z.object({
  room: groupRoomSchema,
  memoryVersion: nonnegativeInteger,
  content: z.string(),
  updatedAt: timestamp,
});
export const groupsInspectCwdParamsSchema = z.strictObject({
  cwd: nonblankString,
  roomId: groupRoomIdSchema.optional(),
  hostId: z.union([z.literal("local"), remotePeerHostIdSchema]).optional(),
});
export const groupsInspectCwdResultSchema = z.object({
  isGitRepo: z.boolean(),
  hasCommits: z.boolean().optional(),
  hasHeadCommit: z.boolean().optional(),
  autoInitGitSupported: z.boolean().optional(),
});
export const groupsCreateMemberThreadParamsSchema = z
  .strictObject({
    harnessId: harnessIdSchema.optional(),
    roleSlug: roleSlugSchema.optional(),
    cwd: nonblankString.optional(),
    title: nonblankString.optional(),
    model: roleModelSchema.optional(),
    thinkingOptionId: harnessThinkingOptionIdSchema.optional(),
    permissionModeId: harnessPermissionModeIdSchema.optional(),
    worktree: z.boolean().optional(),
    branch: nonblankString.optional(),
    projectlessPrompt: nonblankString.optional(),
  })
  .refine(
    (value) => value.harnessId !== undefined || value.roleSlug !== undefined,
    "Provide harnessId or roleSlug",
  );
export const groupsCreateMemberThreadResultSchema = z.object({
  threadId: hostThreadIdSchema,
  harnessId: harnessIdSchema,
  cwd: nonblankString.optional(),
  projectless: z.boolean().optional(),
  roleSnapshot: threadRoleSnapshotSchema.optional(),
});
export const groupMemberConfigCapabilitiesSchema = z.object({
  selectModel: z.boolean(),
  selectThinkingOption: z.boolean(),
  selectPermissionMode: z.boolean(),
  permissionModeScope: harnessPermissionModeScopeSchema.default("live"),
});
export const groupMemberConfigSnapshotSchema = z.object({
  memberId: groupMemberIdSchema,
  threadId: hostThreadIdSchema,
  hostId: remotePeerHostIdSchema.optional(),
  remote: groupMemberRemoteHostSchema.optional(),
  harnessId: harnessIdSchema,
  cwd: z.string().optional(),
  effectiveModel: harnessModelRefSchema.optional(),
  resolvedModelLabel: harnessResolvedModelLabelSchema.optional(),
  effectiveThinkingOptionId: harnessThinkingOptionIdSchema.optional(),
  availableThinkingOptions: z.array(harnessThinkingOptionSchema).optional(),
  effectivePermissionModeId: harnessPermissionModeIdSchema.optional(),
  catalog: harnessModelCatalogSchema.optional(),
  permissionModes: harnessPermissionModeCatalogSchema.optional(),
  capabilities: groupMemberConfigCapabilitiesSchema.optional(),
  running: z.boolean().optional(),
  error: z.string().optional(),
});
export const groupsInspectMemberConfigParamsSchema = z.strictObject({
  ...roomIdentity,
  memberId: groupMemberIdSchema.optional(),
});
export const groupsInspectMemberConfigResultSchema = z.object({
  ...roomIdentity,
  members: z.array(groupMemberConfigSnapshotSchema),
});
export const groupsUpdateMemberConfigParamsSchema = z
  .strictObject({
    ...memberIdentity,
    model: harnessModelRefSchema.optional(),
    thinkingOptionId: harnessThinkingOptionIdSchema.optional(),
    permissionModeId: harnessPermissionModeIdSchema.optional(),
  })
  .refine(
    (value) =>
      value.model !== undefined ||
      value.thinkingOptionId !== undefined ||
      value.permissionModeId !== undefined,
    "Provide at least one configuration field to update",
  );
export const groupsUpdateMemberConfigResultSchema = z.object({
  ...memberIdentity,
  threadId: hostThreadIdSchema,
  hostId: remotePeerHostIdSchema.optional(),
  configuration: harnessConfigurationStateSchema,
});
export const groupMemberUsageSnapshotSchema = z.object({
  memberId: groupMemberIdSchema,
  threadId: hostThreadIdSchema,
  hostId: remotePeerHostIdSchema.optional(),
  remote: groupMemberRemoteHostSchema.optional(),
  harnessId: harnessIdSchema,
  usage: threadUsageSnapshotSchema.nullable(),
  compactSupported: z.boolean().optional(),
  running: z.boolean().optional(),
  error: z.string().optional(),
});
export const groupsInspectUsageParamsSchema = z.strictObject({
  ...roomIdentity,
  memberId: groupMemberIdSchema.optional(),
});
export const groupsInspectUsageResultSchema = z.object({
  ...roomIdentity,
  members: z.array(groupMemberUsageSnapshotSchema),
});
export const groupsCompactMemberParamsSchema = z.strictObject({
  ...memberIdentity,
});
export const groupsCompactMemberResultSchema = z.object({
  ...memberIdentity,
  threadId: hostThreadIdSchema,
  hostId: remotePeerHostIdSchema.optional(),
  accepted: z.boolean(),
  turnId: z.string().min(1).optional(),
});

const groupAttachmentBase64Schema = z
  .string()
  .max(GROUP_ATTACHMENT_RPC_MAX_BASE64_LENGTH)
  .refine(
    (value) => value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(value),
    "Attachment data must be canonical base64",
  );

export const groupsUploadAttachmentParamsSchema = z.strictObject({
  ...roomIdentity,
  name: nonblankString.max(256).optional(),
  mediaType: nonblankString.max(128).optional(),
  dataBase64: groupAttachmentBase64Schema,
});
export const groupsUploadAttachmentResultSchema = z.object({
  attachment: groupAttachmentSchema,
});

export const groupsReadAttachmentImageParamsSchema = z
  .strictObject({
    ...roomIdentity,
    attachmentId: nonblankString.max(GROUP_ATTACHMENT_ID_MAX_LENGTH).optional(),
    path: nonblankString.max(4096).optional(),
  })
  .refine(
    (value) => (value.attachmentId !== undefined) !== (value.path !== undefined),
    "Provide exactly one of attachmentId or path",
  );
export const groupsReadAttachmentImageResultSchema = z.object({
  mediaType: nonblankString.max(128),
  dataBase64: z.string(),
  bytes: nonnegativeInteger,
  width: positiveInteger.optional(),
  height: positiveInteger.optional(),
});

export const groupLocalFileOpenModeSchema = z.enum(["open", "reveal"]);
export const groupsOpenLocalFileParamsSchema = z.strictObject({
  ...roomIdentity,
  path: nonblankString.max(4096),
  mode: groupLocalFileOpenModeSchema,
  line: positiveInteger.optional(),
  column: positiveInteger.optional(),
});
export const groupsOpenLocalFileResultSchema = z.object({
  opened: z.literal(true),
});

export const groupMemberInteractionEntrySchema = z.object({
  memberId: groupMemberIdSchema,
  threadId: hostThreadIdSchema,
  epoch: nonblankString,
  interaction: clientInteractionSchema,
});
export const groupsListInteractionsParamsSchema = z.strictObject({
  ...roomIdentity,
});
export const groupsListInteractionsResultSchema = z.object({
  roomId: groupRoomIdSchema,
  interactions: z.array(groupMemberInteractionEntrySchema),
});

export const groupsRespondInteractionParamsSchema = z.strictObject({
  ...roomIdentity,
  memberId: groupMemberIdSchema,
  requestId: z.union([nonblankString, z.number().int()]),
  epoch: nonblankString,
  result: z.unknown(),
});
export const groupsRespondInteractionResultSchema = z.object({
  resolved: z.boolean(),
});

export const groupInteractionQuestionAnswerSchema = z.strictObject({
  prompt: nonblankString.max(1000),
  answers: z.array(nonblankString.max(2000)).max(64),
  skipped: z.boolean().optional(),
});
export const groupsRecordInteractionAnswerParamsSchema = z.strictObject({
  hostId: remotePeerHostIdSchema,
  threadId: hostThreadIdSchema,
  requestId: z.union([nonblankString, z.number().int()]),
  turnId: nonblankString.optional(),
  items: z.array(groupInteractionQuestionAnswerSchema).min(1).max(32),
});
export const groupsRecordInteractionAnswerResultSchema = z.object({
  recorded: z.boolean(),
});

export type GroupRoomId = z.infer<typeof groupRoomIdSchema>;
export type GroupMemberId = z.infer<typeof groupMemberIdSchema>;
export type GroupMemberHandle = z.infer<typeof groupMemberHandleSchema>;
export type GroupUnmentionedPolicy = z.infer<typeof groupUnmentionedPolicySchema>;
export type GroupMemberStatus = z.infer<typeof groupMemberStatusSchema>;
export type GroupMemberRemoteHost = z.infer<typeof groupMemberRemoteHostSchema>;
export type GroupMember = z.infer<typeof groupMemberSchema>;
export type GroupPendingWake = z.infer<typeof groupPendingWakeSchema>;
export type GroupProjectlessWorkspace = z.infer<typeof groupProjectlessWorkspaceSchema>;
export type GroupRoomRemoteHost = z.infer<typeof groupRoomRemoteHostSchema>;
export type GroupRoom = z.infer<typeof groupRoomSchema>;
export type GroupRoomSummary = z.infer<typeof groupRoomSummarySchema>;

/**
 * Encode a relay hop limit into forward-compatible room fields: `maxAgentHops` stays in `1..20`
 * for readers constrained to that range, while `relayHopLimit` carries `0` or `21..200`.
 */
export function encodeGroupMaxAgentHops(
  hops: number,
): Pick<GroupRoom, "maxAgentHops" | "relayHopLimit"> {
  const validated = maxAgentHopsSchema.parse(hops);
  if (validated >= 1 && validated <= LEGACY_MAX_GROUP_AGENT_HOPS) {
    return { maxAgentHops: validated };
  }
  return {
    maxAgentHops: LEGACY_MAX_GROUP_AGENT_HOPS,
    relayHopLimit: validated,
  };
}

/** Normalize a room's hop fields so `maxAgentHops` always remains within `1..20`. */
export function normalizeGroupRoomMaxAgentHops(room: GroupRoom): GroupRoom {
  const { relayHopLimit: _ignored, ...rest } = room;
  return {
    ...rest,
    ...encodeGroupMaxAgentHops(resolveGroupMaxAgentHops(room)),
  };
}
export type GroupAttachment = z.infer<typeof groupAttachmentSchema>;
export type GroupInteractionAnswer = z.infer<typeof groupInteractionAnswerSchema>;
export type GroupSystemNotice = z.infer<typeof groupSystemNoticeSchema>;
export type GroupMessage = z.infer<typeof groupMessageSchema>;
export type GroupCreateMemberInput = z.infer<typeof groupCreateMemberInputSchema>;
export type GroupCliAutoMemberInput = z.infer<typeof groupCliAutoMemberInputSchema>;
export type GroupCliMemberInput = z.infer<typeof groupCliMemberInputSchema>;
export type GroupCliCreateParams = z.infer<typeof groupCliCreateParamsSchema>;
export type GroupCliAddMemberParams = z.infer<typeof groupCliAddMemberParamsSchema>;
export type GroupCliRemoveMemberParams = z.infer<typeof groupCliRemoveMemberParamsSchema>;
export type GroupCliRemoveMemberResult = z.infer<typeof groupCliRemoveMemberResultSchema>;
export type GroupCliDeleteParams = z.infer<typeof groupCliDeleteParamsSchema>;
export type GroupCliDeleteSkippedReason = z.infer<typeof groupCliDeleteSkippedReasonSchema>;
export type GroupCliDeleteSkippedThread = z.infer<typeof groupCliDeleteSkippedThreadSchema>;
export type GroupCliDeleteFailedThread = z.infer<typeof groupCliDeleteFailedThreadSchema>;
export type GroupCliDeleteResult = z.infer<typeof groupCliDeleteResultSchema>;
export type GroupsListParams = z.infer<typeof groupsListParamsSchema>;
export type GroupsListResult = z.infer<typeof groupsListResultSchema>;
export type GroupsGetParams = z.infer<typeof groupsGetParamsSchema>;
export type GroupsGetResult = z.infer<typeof groupsGetResultSchema>;
export type GroupsCreateParams = z.infer<typeof groupsCreateParamsSchema>;
export type GroupsCreateResult = z.infer<typeof groupsCreateResultSchema>;
export type GroupsUpdateParams = z.infer<typeof groupsUpdateParamsSchema>;
export type GroupsUpdateResult = z.infer<typeof groupsUpdateResultSchema>;
export type GroupsStopParams = z.infer<typeof groupsStopParamsSchema>;
export type GroupsStopResult = z.infer<typeof groupsStopResultSchema>;
export type GroupSteerStatus = z.infer<typeof groupSteerStatusSchema>;
export type GroupSteerTarget = z.infer<typeof groupSteerTargetSchema>;
export type GroupsSteerWakeParams = z.infer<typeof groupsSteerWakeParamsSchema>;
export type GroupsSteerWakeResult = z.infer<typeof groupsSteerWakeResultSchema>;
export type GroupsCancelWakeParams = z.infer<typeof groupsCancelWakeParamsSchema>;
export type GroupsCancelWakeResult = z.infer<typeof groupsCancelWakeResultSchema>;
export type GroupsDeleteParams = z.infer<typeof groupsDeleteParamsSchema>;
export type GroupsDeleteResult = z.infer<typeof groupsDeleteResultSchema>;
export type GroupsAddMemberParams = z.infer<typeof groupsAddMemberParamsSchema>;
export type GroupsAddMemberResult = z.infer<typeof groupsAddMemberResultSchema>;
export type GroupsUpdateMemberParams = z.infer<typeof groupsUpdateMemberParamsSchema>;
export type GroupsUpdateMemberResult = z.infer<typeof groupsUpdateMemberResultSchema>;
export type GroupsRemoveMemberParams = z.infer<typeof groupsRemoveMemberParamsSchema>;
export type GroupsRemoveMemberResult = z.infer<typeof groupsRemoveMemberResultSchema>;
export type GroupsRebindMemberParams = z.infer<typeof groupsRebindMemberParamsSchema>;
export type GroupCliRebindMemberParams = z.infer<typeof groupCliRebindMemberParamsSchema>;
export type GroupsRebindMemberResult = z.infer<typeof groupsRebindMemberResultSchema>;
export type GroupsResetMemberParams = z.infer<typeof groupsResetMemberParamsSchema>;
export type GroupCliResetMemberParams = z.infer<typeof groupCliResetMemberParamsSchema>;
export type GroupsResetMemberResult = z.infer<typeof groupsResetMemberResultSchema>;
export type GroupsResetMembersParams = z.infer<typeof groupsResetMembersParamsSchema>;
export type GroupResetEntry = z.infer<typeof groupResetEntrySchema>;
export type GroupsResetMembersResult = z.infer<typeof groupsResetMembersResultSchema>;
export type GroupCliListMember = z.infer<typeof groupCliListMemberSchema>;
export type GroupCliListEntry = z.infer<typeof groupCliListEntrySchema>;
export type GroupCliListParams = z.infer<typeof groupCliListParamsSchema>;
export type GroupCliListResult = z.infer<typeof groupCliListResultSchema>;
export type GroupsPostMessageParams = z.infer<typeof groupsPostMessageParamsSchema>;
export type GroupsPostMessageResult = z.infer<typeof groupsPostMessageResultSchema>;
export type GroupsReadMessagesParams = z.infer<typeof groupsReadMessagesParamsSchema>;
export type GroupsReadMessagesResult = z.infer<typeof groupsReadMessagesResultSchema>;
export type GroupsReadMemoryParams = z.infer<typeof groupsReadMemoryParamsSchema>;
export type GroupsReadMemoryResult = z.infer<typeof groupsReadMemoryResultSchema>;
export type GroupsUpdateMemoryParams = z.infer<typeof groupsUpdateMemoryParamsSchema>;
export type GroupsUpdateMemoryResult = z.infer<typeof groupsUpdateMemoryResultSchema>;
export type GroupsInspectCwdParams = z.infer<typeof groupsInspectCwdParamsSchema>;
export type GroupsInspectCwdResult = z.infer<typeof groupsInspectCwdResultSchema>;
export type GroupsCreateMemberThreadParams = z.infer<typeof groupsCreateMemberThreadParamsSchema>;
export type GroupsCreateMemberThreadResult = z.infer<typeof groupsCreateMemberThreadResultSchema>;
export type GroupMemberConfigCapabilities = z.infer<typeof groupMemberConfigCapabilitiesSchema>;
export type GroupMemberConfigSnapshot = z.infer<typeof groupMemberConfigSnapshotSchema>;
export type GroupsInspectMemberConfigParams = z.infer<typeof groupsInspectMemberConfigParamsSchema>;
export type GroupsInspectMemberConfigResult = z.infer<typeof groupsInspectMemberConfigResultSchema>;
export type GroupsUpdateMemberConfigParams = z.infer<typeof groupsUpdateMemberConfigParamsSchema>;
export type GroupsUpdateMemberConfigResult = z.infer<typeof groupsUpdateMemberConfigResultSchema>;
export type GroupMemberUsageSnapshot = z.infer<typeof groupMemberUsageSnapshotSchema>;
export type GroupsInspectUsageParams = z.infer<typeof groupsInspectUsageParamsSchema>;
export type GroupsInspectUsageResult = z.infer<typeof groupsInspectUsageResultSchema>;
export type GroupsCompactMemberParams = z.infer<typeof groupsCompactMemberParamsSchema>;
export type GroupsCompactMemberResult = z.infer<typeof groupsCompactMemberResultSchema>;
export type GroupLocalFileOpenMode = z.infer<typeof groupLocalFileOpenModeSchema>;
export type GroupsUploadAttachmentParams = z.infer<typeof groupsUploadAttachmentParamsSchema>;
export type GroupsUploadAttachmentResult = z.infer<typeof groupsUploadAttachmentResultSchema>;
export type GroupsReadAttachmentImageParams = z.infer<typeof groupsReadAttachmentImageParamsSchema>;
export type GroupsReadAttachmentImageResult = z.infer<typeof groupsReadAttachmentImageResultSchema>;
export type GroupsOpenLocalFileParams = z.infer<typeof groupsOpenLocalFileParamsSchema>;
export type GroupsOpenLocalFileResult = z.infer<typeof groupsOpenLocalFileResultSchema>;
export type GroupMemberInteractionEntry = z.infer<typeof groupMemberInteractionEntrySchema>;
export type GroupsListInteractionsParams = z.infer<typeof groupsListInteractionsParamsSchema>;
export type GroupsListInteractionsResult = z.infer<typeof groupsListInteractionsResultSchema>;
export type GroupsRespondInteractionParams = z.infer<typeof groupsRespondInteractionParamsSchema>;
export type GroupsRespondInteractionResult = z.infer<typeof groupsRespondInteractionResultSchema>;
export type GroupInteractionQuestionAnswer = z.infer<typeof groupInteractionQuestionAnswerSchema>;
export type GroupsRecordInteractionAnswerParams = z.infer<
  typeof groupsRecordInteractionAnswerParamsSchema
>;
export type GroupsRecordInteractionAnswerResult = z.infer<
  typeof groupsRecordInteractionAnswerResultSchema
>;
