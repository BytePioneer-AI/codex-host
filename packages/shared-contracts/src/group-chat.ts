import { z } from "zod";
import { roleModelSchema, roleSlugSchema, threadRoleSnapshotSchema } from "./agent-role.js";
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
import { harnessIdSchema, harnessThinkingOptionIdSchema, hostThreadIdSchema } from "./ids.js";

export const GROUP_CONTEXT_MAX_BYTES = 16_384;
export const GROUP_SINGLE_MESSAGE_MAX_BYTES = 4_096;
export const GROUP_MEMORY_BYTES_PER_KB = 1_024;
export const GROUP_MEMORY_MIN_BYTES = GROUP_MEMORY_BYTES_PER_KB;
export const GROUP_MEMORY_MAX_BYTES = 4 * GROUP_MEMORY_BYTES_PER_KB;
export const GROUP_MEMORY_HARD_MAX_BYTES = 256 * GROUP_MEMORY_BYTES_PER_KB;
export const GROUP_MEMORY_MIN_KB = 1;
export const GROUP_MEMORY_DEFAULT_KB = 4;
export const GROUP_MEMORY_MAX_KB = 256;
export const GROUP_NO_REPLY_MARKER = "[[NO_REPLY]]";
export const DEFAULT_GROUP_MAX_AGENT_HOPS = 10;
export const LEGACY_MAX_GROUP_AGENT_HOPS = 20;
export const MAX_GROUP_AGENT_HOPS = 200;
export const GROUP_NOTICE_MAX_LENGTH = 2_000;
export const GROUP_TASK_SUMMARY_MAX_LENGTH = 400;
export const GROUP_WAIT_DEFAULT_TIMEOUT_MS = 120_000;
export const GROUP_WAIT_MAX_TIMEOUT_MS = 1_800_000;
export const GROUP_WAIT_SLICE_MAX_MS = 25_000;
export const GROUP_WAIT_TRANSPORT_GRACE_MS = 15_000;
export const GROUP_MAX_ACTIVE_DISPATCHES_PER_ROOM = 200;
export const GROUP_WAIT_MAX_DISPATCH_IDS = 1_000;

let cachedUtf8Encoder: TextEncoder | null | undefined;
export function groupUtf8ByteLength(text: string): number {
  if (cachedUtf8Encoder === undefined) {
    cachedUtf8Encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;
  }
  if (cachedUtf8Encoder !== null) {
    return cachedUtf8Encoder.encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/** True when an Agent explicitly emits the protocol silence marker and nothing else. */
export function isGroupNoReply(text: string): boolean {
  let candidate = text.trim();
  if (!candidate) return false;
  // Unwrap a single fenced code block (e.g. ```\n[[NO_REPLY]]\n``` or ```text\n[[NO_REPLY]]\n```).
  const fenced = /^(`{3,}|~{3,})[^\n]*\r?\n([\s\S]*?)\r?\n\1$/u.exec(candidate);
  if (fenced) {
    candidate = (fenced[2] ?? "").trim();
  }
  // Unwrap matching lightweight formatting wrappers (backticks, quotes, bold/italic).
  for (let pass = 0; pass < 3; pass++) {
    const prev = candidate;
    if (candidate.startsWith("**") && candidate.endsWith("**") && candidate.length > 4) {
      candidate = candidate.slice(2, -2).trim();
    } else if (candidate.startsWith("__") && candidate.endsWith("__") && candidate.length > 4) {
      candidate = candidate.slice(2, -2).trim();
    } else if (
      candidate.length > 2 &&
      ((candidate.startsWith("`") && candidate.endsWith("`")) ||
        (candidate.startsWith('"') && candidate.endsWith('"')) ||
        (candidate.startsWith("'") && candidate.endsWith("'")) ||
        (candidate.startsWith("*") && candidate.endsWith("*")) ||
        (candidate.startsWith("_") && candidate.endsWith("_")))
    ) {
      candidate = candidate.slice(1, -1).trim();
    }
    if (candidate === prev) break;
  }
  candidate = candidate.replace(/[.。!！]+$/u, "").trim();
  return candidate === GROUP_NO_REPLY_MARKER;
}

const GROUP_NO_REPLY_DIRECTIVE_PATTERN =
  /(?:^|[\s([{"'`*_:;,\-—（【「『“‘：；，、])\[\[NO_REPLY\]\](?:$|[\s)\]}"'`*_.,!?;:。！？；：，、）】」』”’])/u;

/**
 * True when Agent prose (outside Markdown code) includes the standalone `[[NO_REPLY]]` marker,
 * signaling that the reply must not trigger downstream agent relays even if short prose accompanied it.
 */
export function hasGroupNoReplyDirective(text: string): boolean {
  if (isGroupNoReply(text)) return true;
  const prose = maskGroupMentionCode(text);
  return GROUP_NO_REPLY_DIRECTIVE_PATTERN.test(prose);
}

export const remoteGroupRoomIdSchema = z.string().regex(/^remote:[A-Za-z0-9_-]{8,512}$/u);
export const groupRoomIdSchema = z.union([z.uuidv4(), remoteGroupRoomIdSchema]);
export const groupMemberIdSchema = z.uuidv4();
export const groupMemberHandleSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/u);
export const groupRoomModeSchema = z.enum(["chat", "workbench"]);
export const groupMessageChannelSchema = z.enum(["public", "internal"]);
export const groupUnmentionedPolicySchema = z.enum(["none", "last_speaker", "all"]);
export const groupMemberStatusSchema = z.enum(["active", "muted", "removed"]);
export const groupMemberRuntimeStateSchema = z.enum(["idle", "working", "blocked", "queued"]);
export const groupWaitUntilSchema = z.enum(["idle", "blocked", "message"]);
export const groupDispatchStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "blocked",
  "failed",
  "stopped",
  "removed",
  "rebound",
]);
export const groupRoutingActionSchema = z.enum([
  "awakened",
  "queued",
  "coalesced",
  "suppressed",
  "skipped",
  "failed",
  "reset",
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

export const groupMemberWorktreeSchema = z.object({
  path: nonblankString.max(4096),
  branch: nonblankString.max(256),
  base: nonblankString.max(256).optional(),
});

export const groupMemberSchema = z.object({
  memberId: groupMemberIdSchema,
  threadId: hostThreadIdSchema,
  handle: groupMemberHandleSchema,
  displayName: nonblankString,
  note: z.string().optional(),
  roleSlug: roleSlugSchema.optional(),
  roleSnapshot: threadRoleSnapshotSchema.optional(),
  harnessId: harnessIdSchema,
  model: roleModelSchema.optional(),
  thinkingOptionId: harnessThinkingOptionIdSchema.optional(),
  permissionModeId: harnessPermissionModeIdSchema.optional(),
  status: groupMemberStatusSchema,
  projectless: z.boolean().optional(),
  showInSidebar: z.boolean().optional(),
  worktree: groupMemberWorktreeSchema.optional(),
  currentTask: z.string().max(GROUP_TASK_SUMMARY_MAX_LENGTH).optional(),
  currentTaskAt: timestamp.optional(),
  contextResetCount: nonnegativeInteger.optional(),
  joinedAtSeq: nonnegativeInteger,
  lastDeliveredSeq: nonnegativeInteger,
  lastRosterVersion: nonnegativeInteger,
  lastMemoryVersion: nonnegativeInteger.default(0),
  createdAt: timestamp,
});

export const groupProjectlessWorkspaceSchema = z.object({
  workspaceRoot: nonblankString,
  outputDirectory: nonblankString,
});

export const groupRoomRemoteHostSchema = z.object({
  hostId: nonblankString,
  displayName: nonblankString,
  state: nonblankString.optional(),
  color: z.string().optional(),
  attachments: z.boolean().optional(),
  filePreview: z.boolean().optional(),
  memberSidebarVisibility: z.boolean().optional(),
  sharedMemory: z.boolean().optional(),
  leaderMode: z.boolean().optional(),
  sharedMemoryMaxBytes: z.boolean().optional(),
  workbenchMode: z.boolean().optional(),
});

const groupRoomObjectSchema = z
  .object({
    roomId: groupRoomIdSchema,
    title: nonblankString,
    mode: groupRoomModeSchema.optional(),
    defaultCwd: nonblankString,
    projectlessWorkspace: groupProjectlessWorkspaceSchema.optional(),
    unmentionedPolicy: groupUnmentionedPolicySchema.default("none"),
    unmentionedMemberId: groupMemberIdSchema.optional(),
    leaderMemberId: groupMemberIdSchema.optional(),
    leaderSyncedDefaultMember: z.boolean().optional(),
    leaderChangedRosterVersion: positiveInteger.optional(),
    leaderClearedRosterVersion: positiveInteger.optional(),
    allowAgentMentions: z.boolean().default(true),
    maxAgentHops: maxAgentHopsSchema.default(DEFAULT_GROUP_MAX_AGENT_HOPS),
    relayHopLimit: maxAgentHopsSchema.optional(),
    lastSeq: nonnegativeInteger,
    lastSpeakerMemberId: groupMemberIdSchema.optional(),
    rosterVersion: nonnegativeInteger,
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
  attachmentId: nonblankString.max(256),
  name: nonblankString.max(256),
  path: nonblankString.max(4096),
  bytes: nonnegativeInteger,
  mediaType: nonblankString.max(128).optional(),
  width: positiveInteger.optional(),
  height: positiveInteger.optional(),
});

export const groupMessageSchema = z.object({
  roomId: groupRoomIdSchema,
  seq: positiveInteger,
  messageId: nonblankString,
  channel: groupMessageChannelSchema.optional(),
  kind: z.enum(["message", "dispatch", "report", "system"]).optional(),
  dispatchId: nonblankString.max(64).optional(),
  senderType: z.enum(["user", "agent", "system"]),
  senderMemberId: groupMemberIdSchema.optional(),
  senderHandle: groupMemberHandleSchema.optional(),
  senderName: z.string().optional(),
  senderThreadId: hostThreadIdSchema.optional(),
  sourceTurnId: nonblankString.optional(),
  replyToSeq: positiveInteger.optional(),
  triggerSeq: positiveInteger.optional(),
  content: z.string(),
  attachments: z.array(groupAttachmentSchema).max(12).optional(),
  mentionedMemberIds: z.array(groupMemberIdSchema),
  targetMemberIds: z.array(groupMemberIdSchema).optional(),
  mentionAll: z.boolean().optional(),
  freshContext: z.boolean().optional(),
  taskSummary: z.string().max(GROUP_TASK_SUMMARY_MAX_LENGTH).optional(),
  hopCount: nonnegativeInteger,
  durationMs: nonnegativeInteger.optional(),
  createdAt: timestamp,
});

const newThreadOptions = {
  ...optionalMemberEdits,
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
    ...optionalMemberEdits,
    includeRecentHistory: z.boolean().default(true).optional(),
  }),
]);

export const GROUPS_LIST_METHOD = "codexhost/groups/list";
export const GROUPS_GET_METHOD = "codexhost/groups/get";
export const GROUPS_CREATE_METHOD = "codexhost/groups/create";
export const GROUPS_UPDATE_METHOD = "codexhost/groups/update";
export const GROUPS_STOP_METHOD = "codexhost/groups/stop";
export const GROUPS_DELETE_METHOD = "codexhost/groups/delete";
export const GROUPS_ADD_MEMBER_METHOD = "codexhost/groups/member/add";
export const GROUPS_UPDATE_MEMBER_METHOD = "codexhost/groups/member/update";
export const GROUPS_REMOVE_MEMBER_METHOD = "codexhost/groups/member/remove";
export const GROUPS_REBIND_MEMBER_METHOD = "codexhost/groups/member/rebind";
export const GROUPS_RESET_MEMBER_METHOD = "codexhost/groups/member/reset";
export const GROUPS_DISPATCH_METHOD = "codexhost/groups/dispatch";
export const GROUPS_STATUS_METHOD = "codexhost/groups/status";
export const GROUPS_WAIT_METHOD = "codexhost/groups/wait";
export const GROUPS_EXPLAIN_METHOD = "codexhost/groups/explain";
export const GROUPS_POST_MESSAGE_METHOD = "codexhost/groups/message/post";
export const GROUPS_READ_MESSAGES_METHOD = "codexhost/groups/messages/read";
export const GROUPS_READ_MEMORY_METHOD = "codexhost/groups/memory/read";
export const GROUPS_UPDATE_MEMORY_METHOD = "codexhost/groups/memory/update";
export const GROUPS_INSPECT_CWD_METHOD = "codexhost/groups/cwd/inspect";
export const GROUPS_INSPECT_MEMBER_CONFIG_METHOD = "codexhost/groups/member/config/inspect";
export const GROUPS_UPDATE_MEMBER_CONFIG_METHOD = "codexhost/groups/member/config/update";
export const GROUPS_CHANGED_EVENT = "codexhost/groups/changed";

/** Compute the transport timeout for blocking group wait / dispatch(wait: true) RPC calls. */
export function groupWaitRequestTimeoutMs(
  method: string,
  params: unknown,
  graceMs = GROUP_WAIT_TRANSPORT_GRACE_MS,
): number | undefined {
  if (method !== GROUPS_WAIT_METHOD && method !== GROUPS_DISPATCH_METHOD) {
    return undefined;
  }
  const obj =
    params && typeof params === "object" ? (params as Record<string, unknown>) : undefined;
  if (method === GROUPS_DISPATCH_METHOD && obj?.wait !== true) {
    return undefined;
  }
  const rawTimeout =
    typeof obj?.timeoutMs === "number" && Number.isFinite(obj.timeoutMs)
      ? obj.timeoutMs
      : GROUP_WAIT_DEFAULT_TIMEOUT_MS;
  return Math.min(GROUP_WAIT_MAX_TIMEOUT_MS, Math.max(1, rawTimeout)) + graceMs;
}

const roomIdentity = { roomId: groupRoomIdSchema };
const memberIdentity = { ...roomIdentity, memberId: groupMemberIdSchema };
const roomEdits = {
  title: nonblankString.optional(),
  unmentionedPolicy: groupUnmentionedPolicySchema.optional(),
  allowAgentMentions: z.boolean().optional(),
  maxAgentHops: maxAgentHopsSchema.optional(),
  memoryMaxBytes: memoryMaxBytesSchema.optional(),
};

export const groupsListParamsSchema = z.strictObject({});
export const groupsListResultSchema = z.object({
  rooms: z.array(groupRoomSchema),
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
    mode: groupRoomModeSchema.optional(),
    defaultCwd: nonblankString.optional(),
    leaderMemberIndex: nonnegativeInteger.optional(),
    members: z.array(groupCreateMemberInputSchema),
  })
  .superRefine(({ leaderMemberIndex, members }, context) => {
    if (leaderMemberIndex !== undefined && leaderMemberIndex >= members.length) {
      context.addIssue({
        code: "custom",
        path: ["leaderMemberIndex"],
        message: "Leader member index must reference a member in the room",
      });
    }
  });
export const groupsCreateResultSchema = z.object({ room: groupRoomSchema });
export const groupsUpdateParamsSchema = z
  .strictObject({
    ...roomIdentity,
    ...roomEdits,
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
export const groupsStopParamsSchema = z.strictObject({
  ...roomIdentity,
  cancelActiveTurns: z.boolean().optional(),
});
export const groupsStopResultSchema = z.object({
  room: groupRoomSchema,
  clearedPendingMemberIds: z.array(groupMemberIdSchema),
  cancelledMemberIds: z.array(groupMemberIdSchema).optional(),
  cancelFailedMemberIds: z.array(groupMemberIdSchema).optional(),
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
  redeliverFrom: positiveInteger.optional(),
  note: z.string().optional(),
});
export const groupCliRebindMemberParamsSchema = z
  .strictObject({
    ...roomIdentity,
    memberId: groupMemberIdSchema.optional(),
    memberHandle: groupMemberHandleSchema.optional(),
    threadId: hostThreadIdSchema,
    redeliverFrom: positiveInteger.optional(),
    note: z.string().optional(),
  })
  .refine(
    (value) => (value.memberId !== undefined) !== (value.memberHandle !== undefined),
    "Provide exactly one of memberId or memberHandle",
  );
export const groupsRebindMemberResultSchema = z.object({
  room: groupRoomSchema,
  member: groupMemberSchema,
  previousThreadId: hostThreadIdSchema,
  awakened: z.boolean(),
});
export const groupsResetMemberParamsSchema = z.strictObject(memberIdentity);
export const groupCliResetMemberParamsSchema = z
  .strictObject({
    ...roomIdentity,
    memberId: groupMemberIdSchema.optional(),
    memberHandle: groupMemberHandleSchema.optional(),
  })
  .refine(
    (value) => (value.memberId !== undefined) !== (value.memberHandle !== undefined),
    "Provide exactly one of memberId or memberHandle",
  );
export const groupsResetMemberResultSchema = z.object({
  room: groupRoomSchema,
  member: groupMemberSchema,
  previousThreadId: hostThreadIdSchema,
});
export const groupsDispatchParamsSchema = z
  .strictObject({
    ...roomIdentity,
    memberId: groupMemberIdSchema.optional(),
    memberHandle: groupMemberHandleSchema.optional(),
    content: z.string().max(64_000),
    attachments: z.array(groupAttachmentSchema).max(12).optional(),
    replyToSeq: positiveInteger.optional(),
    taskSummary: z.string().max(GROUP_TASK_SUMMARY_MAX_LENGTH).optional(),
    freshContext: z.boolean().optional(),
    wait: z.boolean().optional(),
    waitUntil: z.array(groupWaitUntilSchema).max(3).optional(),
    timeoutMs: z.int().min(1).max(GROUP_WAIT_MAX_TIMEOUT_MS).optional(),
  })
  .superRefine((value, context) => {
    if ((value.memberId !== undefined) === (value.memberHandle !== undefined)) {
      context.addIssue({
        code: "custom",
        path: ["memberId"],
        message: "Provide exactly one of memberId or memberHandle",
      });
    }
    if (value.content.trim().length === 0 && (value.attachments?.length ?? 0) === 0) {
      context.addIssue({
        code: "custom",
        path: ["content"],
        message: "Dispatch content or at least one attachment is required",
      });
    }
    if (value.waitUntil?.includes("message")) {
      context.addIssue({
        code: "custom",
        path: ["waitUntil"],
        message: "Dispatch wait supports only idle or blocked (not message)",
      });
    }
  });
export const groupMemberStatusSnapshotSchema = z.object({
  memberId: groupMemberIdSchema,
  threadId: hostThreadIdSchema,
  handle: groupMemberHandleSchema,
  displayName: nonblankString,
  harnessId: harnessIdSchema,
  model: roleModelSchema.optional(),
  thinkingOptionId: harnessThinkingOptionIdSchema.optional(),
  permissionModeId: harnessPermissionModeIdSchema.optional(),
  status: groupMemberStatusSchema,
  runtimeState: groupMemberRuntimeStateSchema,
  isLeader: z.boolean(),
  activeTurnId: nonblankString.optional(),
  activeDispatchId: nonblankString.max(64).optional(),
  queuedDispatchCount: nonnegativeInteger.optional(),
  startedAtMs: nonnegativeInteger.optional(),
  currentTask: z.string().max(GROUP_TASK_SUMMARY_MAX_LENGTH).optional(),
  currentTaskAt: timestamp.optional(),
  worktree: groupMemberWorktreeSchema.optional(),
  lastDeliveredSeq: nonnegativeInteger,
  contextResetCount: nonnegativeInteger,
});
export const groupDispatchRecordSchema = z.object({
  dispatchId: nonblankString.max(64),
  dispatchSeq: positiveInteger,
  targetMemberId: groupMemberIdSchema,
  targetHandle: groupMemberHandleSchema,
  targetDisplayName: nonblankString,
  requesterMemberId: groupMemberIdSchema.optional(),
  status: groupDispatchStatusSchema,
  freshContext: z.boolean().optional(),
  taskSummary: z.string().max(GROUP_TASK_SUMMARY_MAX_LENGTH).optional(),
  createdAt: timestamp,
  startedAt: timestamp.optional(),
  completedAt: timestamp.optional(),
  durationMs: nonnegativeInteger.optional(),
  reply: groupMessageSchema.optional(),
  error: z.string().optional(),
});
export const groupsStatusParamsSchema = z
  .strictObject({
    ...roomIdentity,
    memberId: groupMemberIdSchema.optional(),
    memberHandle: groupMemberHandleSchema.optional(),
  })
  .refine(
    (value) => !(value.memberId !== undefined && value.memberHandle !== undefined),
    "Provide at most one of memberId or memberHandle",
  );
export const groupsStatusResultSchema = z.object({
  roomId: groupRoomIdSchema,
  title: nonblankString,
  mode: groupRoomModeSchema,
  relayPaused: z.boolean(),
  lastSeq: nonnegativeInteger,
  updatedAt: timestamp,
  members: z.array(groupMemberStatusSnapshotSchema),
  activeDispatches: z.array(groupDispatchRecordSchema).optional(),
});
export const groupsWaitParamsSchema = z
  .strictObject({
    ...roomIdentity,
    memberId: groupMemberIdSchema.optional(),
    memberHandle: groupMemberHandleSchema.optional(),
    dispatchId: nonblankString.max(64).optional(),
    dispatchIds: z.array(nonblankString.max(64)).max(GROUP_WAIT_MAX_DISPATCH_IDS).optional(),
    all: z.boolean().optional(),
    until: z.array(groupWaitUntilSchema).max(3).optional(),
    afterSeq: nonnegativeInteger.optional(),
    timeoutMs: z.int().min(1).max(GROUP_WAIT_MAX_TIMEOUT_MS).optional(),
  })
  .superRefine((value, context) => {
    if (value.memberId !== undefined && value.memberHandle !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["memberId"],
        message: "Provide at most one of memberId or memberHandle",
      });
    }
    if (
      value.all === true &&
      (value.memberId !== undefined ||
        value.memberHandle !== undefined ||
        value.dispatchId !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["all"],
        message: "Cannot combine all with memberId, memberHandle, or dispatchId",
      });
    }
    if (
      (value.dispatchId !== undefined || value.dispatchIds !== undefined) &&
      (value.memberId !== undefined || value.memberHandle !== undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: [value.dispatchId !== undefined ? "dispatchId" : "dispatchIds"],
        message: "Cannot combine dispatchId(s) with memberId or memberHandle",
      });
    }
    if (value.dispatchId !== undefined && value.dispatchIds !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["dispatchIds"],
        message: "Cannot combine dispatchId and dispatchIds",
      });
    }
    if (
      (value.dispatchId !== undefined || value.dispatchIds !== undefined || value.all === true) &&
      value.until?.includes("message")
    ) {
      context.addIssue({
        code: "custom",
        path: ["until"],
        message:
          "Cannot combine until=message with dispatchId, dispatchIds, or all; use idle or blocked",
      });
    }
  });
export const groupsWaitResultSchema = z.object({
  roomId: groupRoomIdSchema,
  matched: z.boolean(),
  timedOut: z.boolean(),
  reason: z.enum([
    "idle",
    "blocked",
    "message",
    "completed",
    "failed",
    "timeout",
    "member_removed",
    "member_rebound",
    "room_deleted",
    "room_stopped",
  ]),
  lastSeq: nonnegativeInteger,
  afterSeq: nonnegativeInteger.optional(),
  dispatchId: nonblankString.max(64).optional(),
  member: groupMemberStatusSnapshotSchema.optional(),
  latestMessage: groupMessageSchema.optional(),
  completedDispatches: z.array(groupDispatchRecordSchema).optional(),
});
export const groupsDispatchResultSchema = z.object({
  room: groupRoomSchema,
  dispatchId: nonblankString.max(64),
  queued: z.boolean(),
  queuePosition: nonnegativeInteger.optional(),
  message: groupMessageSchema,
  member: groupMemberSchema,
  resetApplied: z.boolean(),
  previousThreadId: hostThreadIdSchema.optional(),
  awakenedMemberIds: z.array(groupMemberIdSchema),
  reply: groupMessageSchema.optional(),
  waitResult: groupsWaitResultSchema.optional(),
});
export const groupRoutingDecisionSchema = z.object({
  timestamp,
  seq: nonnegativeInteger.optional(),
  memberId: groupMemberIdSchema.optional(),
  displayName: z.string().optional(),
  action: groupRoutingActionSchema,
  reasonCode: nonblankString,
  detail: z.string().optional(),
});
export const groupsExplainParamsSchema = z
  .strictObject({
    ...roomIdentity,
    seq: positiveInteger.optional(),
    memberId: groupMemberIdSchema.optional(),
    memberHandle: groupMemberHandleSchema.optional(),
    limit: positiveInteger.max(100).optional(),
  })
  .refine(
    (value) => !(value.memberId !== undefined && value.memberHandle !== undefined),
    "Provide at most one of memberId or memberHandle",
  );
export const groupsExplainResultSchema = z.object({
  roomId: groupRoomIdSchema,
  mode: groupRoomModeSchema,
  relayPaused: z.boolean(),
  allowAgentMentions: z.boolean(),
  leaderMemberId: groupMemberIdSchema.optional(),
  decisions: z.array(groupRoutingDecisionSchema),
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
  mode: groupRoomModeSchema.optional(),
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
export const groupsPostMessageParamsSchema = z
  .strictObject({
    ...roomIdentity,
    content: z.string().max(64_000),
    attachments: z.array(groupAttachmentSchema).max(12).optional(),
    replyToSeq: positiveInteger.optional(),
    targetMemberIds: z.array(groupMemberIdSchema).optional(),
    mentionAll: z.boolean().optional(),
    notice: z.boolean().optional(),
    freshContext: z.boolean().optional(),
    taskSummary: z.string().max(GROUP_TASK_SUMMARY_MAX_LENGTH).optional(),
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
        value.mentionAll === true ||
        (value.attachments?.length ?? 0) > 0
      ) {
        context.addIssue({
          code: "custom",
          path: ["notice"],
          message: "System notices cannot target members or include attachments",
        });
      }
      return;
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
});
export const groupsInspectCwdResultSchema = z.object({
  isGitRepo: z.boolean(),
  hasCommits: z.boolean().optional(),
  hasHeadCommit: z.boolean().optional(),
  autoInitGitSupported: z.boolean().optional(),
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
  configuration: harnessConfigurationStateSchema,
});

export type GroupRoomId = z.infer<typeof groupRoomIdSchema>;
export type GroupMemberId = z.infer<typeof groupMemberIdSchema>;
export type GroupMemberHandle = z.infer<typeof groupMemberHandleSchema>;
export type GroupRoomMode = z.infer<typeof groupRoomModeSchema>;
export type GroupMessageChannel = z.infer<typeof groupMessageChannelSchema>;
export type GroupDispatchStatus = z.infer<typeof groupDispatchStatusSchema>;
export type GroupDispatchRecord = z.infer<typeof groupDispatchRecordSchema>;
export type GroupMemberWorktree = z.infer<typeof groupMemberWorktreeSchema>;
export type GroupMemberRuntimeState = z.infer<typeof groupMemberRuntimeStateSchema>;
export type GroupWaitUntil = z.infer<typeof groupWaitUntilSchema>;
export type GroupRoutingAction = z.infer<typeof groupRoutingActionSchema>;
export type GroupRoutingDecision = z.infer<typeof groupRoutingDecisionSchema>;
export type GroupUnmentionedPolicy = z.infer<typeof groupUnmentionedPolicySchema>;
export type GroupMemberStatus = z.infer<typeof groupMemberStatusSchema>;
export type GroupMember = z.infer<typeof groupMemberSchema>;
export type GroupProjectlessWorkspace = z.infer<typeof groupProjectlessWorkspaceSchema>;
export type GroupRoomRemoteHost = z.infer<typeof groupRoomRemoteHostSchema>;
export type GroupRoom = z.infer<typeof groupRoomSchema>;
export type GroupRoomSummary = z.infer<typeof groupRoomSummarySchema>;

/** Resolve a room's effective collaboration mode (defaults to `"chat"` for legacy rooms). */
export function resolveGroupRoomMode(room?: Pick<GroupRoom, "mode"> | null): GroupRoomMode {
  return room?.mode ?? "chat";
}

/** Resolve a room's effective shared memory byte limit (defaults to `GROUP_MEMORY_MAX_BYTES`). */
export function resolveGroupMemoryMaxBytes(
  room?: Pick<GroupRoom, "memoryMaxBytes"> | null,
): number {
  return room?.memoryMaxBytes ?? GROUP_MEMORY_MAX_BYTES;
}

/** Resolve a room's effective relay hop limit (`0` = unlimited, `1..200` = finite cap). */
export function resolveGroupMaxAgentHops(
  room: Pick<GroupRoom, "maxAgentHops" | "relayHopLimit">,
): number {
  return room.relayHopLimit ?? room.maxAgentHops;
}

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
export type GroupMessage = z.infer<typeof groupMessageSchema>;
export type GroupCreateMemberInput = z.infer<typeof groupCreateMemberInputSchema>;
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
export type GroupsDispatchParams = z.infer<typeof groupsDispatchParamsSchema>;
export type GroupsDispatchResult = z.infer<typeof groupsDispatchResultSchema>;
export type GroupMemberStatusSnapshot = z.infer<typeof groupMemberStatusSnapshotSchema>;
export type GroupsStatusParams = z.infer<typeof groupsStatusParamsSchema>;
export type GroupsStatusResult = z.infer<typeof groupsStatusResultSchema>;
export type GroupsWaitParams = z.infer<typeof groupsWaitParamsSchema>;
export type GroupsWaitResult = z.infer<typeof groupsWaitResultSchema>;
export type GroupsExplainParams = z.infer<typeof groupsExplainParamsSchema>;
export type GroupsExplainResult = z.infer<typeof groupsExplainResultSchema>;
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
export type GroupMemberConfigCapabilities = z.infer<typeof groupMemberConfigCapabilitiesSchema>;
export type GroupMemberConfigSnapshot = z.infer<typeof groupMemberConfigSnapshotSchema>;
export type GroupsInspectMemberConfigParams = z.infer<typeof groupsInspectMemberConfigParamsSchema>;
export type GroupsInspectMemberConfigResult = z.infer<typeof groupsInspectMemberConfigResultSchema>;
export type GroupsUpdateMemberConfigParams = z.infer<typeof groupsUpdateMemberConfigParamsSchema>;
export type GroupsUpdateMemberConfigResult = z.infer<typeof groupsUpdateMemberConfigResultSchema>;

export const GROUP_MEMBER_MENTION_SCHEME = "group-member://";
export const GROUP_MEMBER_MENTION_ALL_TARGET = "all";

const GROUP_MEMBER_MENTION_LINK_PATTERN =
  /\[@([^\]\n]+)\]\(group-member:\/\/([A-Za-z0-9._:%-]+)\)/gu;

function sanitizeGroupMentionLabel(label: string): string {
  const cleaned = label
    .trim()
    .replace(/^@+/u, "")
    .replace(/[[\]()\n\r]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.length > 0 ? cleaned : "member";
}

function encodeGroupMentionTarget(target: string): string {
  const trimmed = target.trim();
  if (!trimmed) throw new Error("Group mention target must not be empty");
  return encodeURIComponent(trimmed).replace(/%3A/giu, ":");
}

function decodeGroupMentionTarget(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

/**
 * Format an internal group mention carrier `[@displayName](group-member://<target>)`
 * shared by the composer, Host mention parser, Agent roster, and message renderers.
 */
export function formatGroupMemberMentionLink(label: string, target: string): string {
  return `[@${sanitizeGroupMentionLabel(label)}](${GROUP_MEMBER_MENTION_SCHEME}${encodeGroupMentionTarget(target)})`;
}

export type GroupMentionSegment =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "mention";
      readonly label: string;
      readonly target: string;
      readonly raw: string;
    };

/** Split plain text into prose runs and structured `group-member://` mentions. */
export function splitGroupMentionSegments(text: string): GroupMentionSegment[] {
  const segments: GroupMentionSegment[] = [];
  let cursor = 0;
  for (const match of text.matchAll(GROUP_MEMBER_MENTION_LINK_PATTERN)) {
    const start = match.index ?? 0;
    const raw = match[0];
    const label = match[1]?.trim() ?? "";
    const decoded = match[2] ? decodeGroupMentionTarget(match[2]) : null;
    if (!label || decoded === null) continue;
    if (start > cursor) segments.push({ kind: "text", text: text.slice(cursor, start) });
    segments.push({ kind: "mention", label, target: decoded, raw });
    cursor = start + raw.length;
  }
  if (cursor < text.length) segments.push({ kind: "text", text: text.slice(cursor) });
  return segments;
}

function isIndentedCodeLine(line: string): boolean {
  return /^(?: {4}| {0,3}\t)/u.test(line);
}

/** Mask CommonMark fenced, indented, and inline code while preserving exact character offsets. */
export function maskGroupMentionCode(content: string): string {
  const lines = content.split("\n");
  let fence: { run: string; quotes: number } | undefined;
  let inParagraph = false;
  let prevQuotes = 0;
  const proseLines: string[] = [];

  for (const line of lines) {
    let body = line;
    let quotes = 0;
    while (/^ {0,3}>[ \t]?/u.test(body)) {
      body = body.replace(/^ {0,3}>[ \t]?/u, "");
      quotes++;
    }
    const blank = body.trim().length === 0;
    if (fence && quotes < fence.quotes && !blank) fence = undefined;
    if (quotes !== prevQuotes && isIndentedCodeLine(body)) inParagraph = false;
    prevQuotes = quotes;

    const marker = /^ *(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?(`{3,}|~{3,})([^\r]*)\r?$/u.exec(body);
    const run = marker?.[1];
    const rest = marker?.[2] ?? "";
    if (fence) {
      if (run && run[0] === fence.run[0] && run.length >= fence.run.length && !rest.trim()) {
        fence = undefined;
        inParagraph = false;
      }
      proseLines.push(" ".repeat(line.length));
      continue;
    }
    if (blank) {
      inParagraph = false;
      proseLines.push(" ".repeat(line.length));
      continue;
    }
    if (!inParagraph && isIndentedCodeLine(body)) {
      proseLines.push(" ".repeat(line.length));
      continue;
    }
    if (run && (run[0] === "~" || !rest.includes("`"))) {
      fence = { run, quotes };
      inParagraph = false;
      proseLines.push(" ".repeat(line.length));
      continue;
    }

    inParagraph = true;
    proseLines.push(body.padStart(line.length, " "));
  }

  return proseLines
    .join("\n")
    .split(/(\n\s*\n)/u)
    .map((paragraph) => {
      const runs = [...paragraph.matchAll(/`+/gu)];
      const nextByLength = new Map<number, number>();
      const closing: (number | undefined)[] = [];
      for (let i = runs.length - 1; i >= 0; i--) {
        const length = runs[i]![0].length;
        closing[i] = nextByLength.get(length);
        nextByLength.set(length, i);
      }
      let output = "";
      let cursor = 0;
      for (let i = 0; i < runs.length; i++) {
        const start = runs[i]!.index;
        const end = closing[i];
        if (end === undefined) continue;
        let escapes = 0;
        while (paragraph[start - escapes - 1] === "\\") escapes++;
        if (escapes % 2) continue;
        const endOffset = runs[end]!.index + runs[end]![0].length;
        // A non-whitespace gap prevents multi-word mentions from matching across inline code.
        output += paragraph.slice(cursor, start) + "\0".repeat(endOffset - start);
        cursor = endOffset;
        i = end;
      }
      return output + paragraph.slice(cursor);
    })
    .join("");
}

/** Replace internal `group-member://` carriers with readable `@label` text for excerpts/previews. */
export function stripGroupMentionLinks(text: string): string {
  return text.replace(
    GROUP_MEMBER_MENTION_LINK_PATTERN,
    (full, label: string, rawTarget: string) =>
      label.trim() && decodeGroupMentionTarget(rawTarget) !== null ? `@${label.trim()}` : full,
  );
}

export interface ParsedGroupContextEntry {
  readonly seq?: number;
  readonly from: string;
  readonly senderType?: "user" | "agent" | "system";
  readonly content: string;
}

export interface ParsedGroupContextMessage {
  readonly roomTitle: string;
  readonly roomId?: string;
  readonly you?: string;
  readonly messages: readonly ParsedGroupContextEntry[];
  readonly hasOmittedEarlier: boolean;
}

function unescapeGroupXml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#(\d+));/gu, (full, entity: string, digits?: string) => {
    if (digits !== undefined) return String.fromCharCode(Number(digits));
    switch (entity) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      default:
        return full;
    }
  });
}

function readXmlAttribute(attrs: string, name: string): string | undefined {
  const match = new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "u").exec(attrs);
  return match?.[1] === undefined ? undefined : unescapeGroupXml(match[1]);
}

/**
 * Parse a `<codexhost_group ...>...</codexhost_group>` wake envelope sent to a member Thread
 * into display-ready structured data, supporting both slim and legacy envelopes.
 */
export function parseGroupContextMessage(text: string): ParsedGroupContextMessage | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("<codexhost_group ") || !trimmed.endsWith("</codexhost_group>")) {
    return null;
  }
  const openMatch = /^<codexhost_group(\s[^>]*)>/u.exec(trimmed);
  if (!openMatch?.[1]) return null;
  const openAttrs = openMatch[1];
  const roomTitle = readXmlAttribute(openAttrs, "room");
  if (roomTitle === undefined) return null;
  const roomId = readXmlAttribute(openAttrs, "room_id");
  const you = readXmlAttribute(openAttrs, "you");

  const messagesOpen = trimmed.indexOf("<messages>");
  const messagesClose = trimmed.lastIndexOf("</messages>");
  if (messagesOpen < 0 || messagesClose < messagesOpen) return null;

  const inner = trimmed.slice(messagesOpen + "<messages>".length, messagesClose);
  const messages: ParsedGroupContextEntry[] = [];
  const msgPattern = /<msg(\s[^>]*)>([\s\S]*?)<\/msg>/gu;
  for (const match of inner.matchAll(msgPattern)) {
    const attrs = match[1] ?? "";
    const rawContent = match[2] ?? "";
    const from = readXmlAttribute(attrs, "from") ?? "user";
    const seqRaw = readXmlAttribute(attrs, "seq");
    const seq = seqRaw !== undefined && /^\d+$/u.test(seqRaw) ? Number(seqRaw) : undefined;
    const senderTypeRaw = readXmlAttribute(attrs, "sender_type");
    const senderType =
      senderTypeRaw === "user" || senderTypeRaw === "agent" || senderTypeRaw === "system"
        ? senderTypeRaw
        : from === "user"
          ? "user"
          : "agent";
    messages.push({
      ...(seq === undefined ? {} : { seq }),
      from,
      senderType,
      content: unescapeGroupXml(rawContent),
    });
  }

  return {
    roomTitle,
    ...(roomId === undefined ? {} : { roomId }),
    ...(you === undefined ? {} : { you }),
    messages,
    hasOmittedEarlier: trimmed.slice(0, messagesOpen).includes("Earlier messages ("),
  };
}
