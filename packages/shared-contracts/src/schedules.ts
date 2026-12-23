import { z } from "zod";
import { roleModelSchema, roleSlugSchema } from "./agent-role.js";
import { groupMemberIdSchema, groupRoomIdSchema } from "./group-chat.js";
import { harnessPermissionModeIdSchema } from "./harness-permission-modes.js";
import { harnessIdSchema, harnessThinkingOptionIdSchema, hostThreadIdSchema } from "./ids.js";
import {
  SCHEDULE_FORMAT_VERSION,
  SCHEDULE_MAX_NAME_LENGTH,
  SCHEDULE_MAX_PROMPT_BYTES,
  SCHEDULE_MIN_INTERVAL_MINUTES,
  scheduleUtf8ByteLength,
  validateScheduleTrigger,
  type ScheduleDeliveryRef,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleTarget,
  type ScheduleTrigger,
} from "./schedules-pure.js";

const nonblankString = z.string().trim().min(1);
const finiteEpochMs = z.number().finite().nonnegative();
const positiveInteger = z.number().int().positive();
const nonnegativeInteger = z.number().int().nonnegative();

const UUID_V4_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export const scheduleIdSchema = z.string().regex(UUID_V4_PATTERN, "Schedule ID must be a UUIDv4");

export const scheduleNameSchema = z.string().trim().min(1).max(SCHEDULE_MAX_NAME_LENGTH);

export const schedulePromptSchema = z
  .string()
  .refine((value) => value.trim().length > 0, "Schedule prompt must not be empty")
  .refine(
    (value) => scheduleUtf8ByteLength(value) <= SCHEDULE_MAX_PROMPT_BYTES,
    `Schedule prompt must be at most ${SCHEDULE_MAX_PROMPT_BYTES} UTF-8 bytes`,
  );

export const scheduleStatusSchema = z.enum(["active", "paused", "completed", "auto_paused"]);
export const scheduleBusyPolicySchema = z.enum(["queue", "skip"]);
export const scheduleMisfirePolicySchema = z.enum(["skip"]);
export const scheduleRunTriggerKindSchema = z.enum(["scheduled", "manual"]);
export const scheduleRunStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "completed_silent",
  "failed",
  "skipped_missed",
  "skipped_busy",
  "skipped_target_gone",
  "interrupted",
]);

const scheduleOnceTriggerSchema = z.object({
  kind: z.literal("once"),
  runAt: z.number().finite().positive(),
  timezone: nonblankString.max(128),
});

const scheduleEveryTriggerSchema = z.object({
  kind: z.literal("every"),
  intervalMinutes: z.number().int().min(SCHEDULE_MIN_INTERVAL_MINUTES),
  anchorAt: finiteEpochMs.optional().catch(undefined),
  timezone: nonblankString.max(128),
});

const scheduleDailyTriggerSchema = z.object({
  kind: z.literal("daily"),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  timezone: nonblankString.max(128),
});

const scheduleWeeklyTriggerSchema = z.object({
  kind: z.literal("weekly"),
  weekdays: z.array(z.number().int().min(0).max(6)).min(1).max(7),
  hour: z.number().int().min(0).max(23),
  minute: z.number().int().min(0).max(59),
  timezone: nonblankString.max(128),
});

const scheduleCronTriggerSchema = z.object({
  kind: z.literal("cron"),
  expression: nonblankString.max(256),
  timezone: nonblankString.max(128),
});

export const scheduleTriggerSchema: z.ZodType<ScheduleTrigger> = z.discriminatedUnion("kind", [
  scheduleOnceTriggerSchema,
  scheduleEveryTriggerSchema,
  scheduleDailyTriggerSchema,
  scheduleWeeklyTriggerSchema,
  scheduleCronTriggerSchema,
]);

export const validatedScheduleTriggerSchema = scheduleTriggerSchema.superRefine(
  (trigger, context) => {
    const check = validateScheduleTrigger(trigger);
    if (!check.ok) {
      context.addIssue({
        code: "custom",
        message: check.message,
      });
    }
  },
);

const scheduleThreadTargetSchema = z.object({
  kind: z.literal("thread"),
  threadId: hostThreadIdSchema,
  threadTitleSnapshot: z.string().max(4_096).optional().catch(undefined),
  harnessIdSnapshot: harnessIdSchema.optional().catch(undefined),
});

const scheduleNewThreadTargetSchema = z
  .object({
    kind: z.literal("new_thread"),
    sessionMode: z.enum(["reuse", "per_run"]),
    boundThreadId: hostThreadIdSchema.optional().catch(undefined),
    harnessId: harnessIdSchema.optional().catch(undefined),
    roleSlug: roleSlugSchema.optional().catch(undefined),
    model: roleModelSchema.optional().catch(undefined),
    thinkingOptionId: harnessThinkingOptionIdSchema.optional().catch(undefined),
    permissionModeId: harnessPermissionModeIdSchema.optional().catch(undefined),
    cwd: nonblankString.max(16_384),
    worktree: nonblankString.max(256).optional().catch(undefined),
    titlePrefix: z.string().max(120).optional().catch(undefined),
    showInSidebar: z.boolean().optional().catch(undefined),
  })
  .superRefine((target, context) => {
    if (!target.harnessId && !target.roleSlug) {
      context.addIssue({
        code: "custom",
        path: ["harnessId"],
        message: "A new_thread target requires harnessId or roleSlug",
      });
    }
  });

const scheduleGroupTargetSchema = z
  .object({
    kind: z.literal("group"),
    roomId: groupRoomIdSchema,
    roomNameSnapshot: z.string().max(256).optional().catch(undefined),
    mentionMode: z.enum(["room_default", "members", "all"]),
    targetMemberIds: z.array(groupMemberIdSchema).max(64).optional().catch(undefined),
  })
  .superRefine((target, context) => {
    if (
      target.mentionMode === "members" &&
      (!target.targetMemberIds || target.targetMemberIds.length === 0)
    ) {
      context.addIssue({
        code: "custom",
        path: ["targetMemberIds"],
        message: 'Group target with mentionMode "members" requires non-empty targetMemberIds',
      });
    }
  });

export const scheduleTargetSchema: z.ZodType<ScheduleTarget> = z.discriminatedUnion("kind", [
  scheduleThreadTargetSchema,
  scheduleNewThreadTargetSchema,
  scheduleGroupTargetSchema,
]);

export const scheduleDeliveryRefSchema: z.ZodType<ScheduleDeliveryRef> = z.object({
  threadId: hostThreadIdSchema.optional().catch(undefined),
  turnId: nonblankString.optional().catch(undefined),
  roomId: groupRoomIdSchema.optional().catch(undefined),
  messageSeq: positiveInteger.optional().catch(undefined),
  messageId: nonblankString.optional().catch(undefined),
  mailboxCoalesced: z.boolean().optional().catch(undefined),
});

export const scheduleRecordSchema: z.ZodType<ScheduleRecord> = z.object({
  formatVersion: z.literal(SCHEDULE_FORMAT_VERSION),
  id: scheduleIdSchema,
  name: scheduleNameSchema,
  prompt: schedulePromptSchema,
  enabled: z.boolean(),
  status: scheduleStatusSchema,
  autoPauseReason: z.string().max(1_024).optional().catch(undefined),
  trigger: scheduleTriggerSchema,
  target: scheduleTargetSchema,
  busyPolicy: scheduleBusyPolicySchema.default("queue"),
  misfirePolicy: scheduleMisfirePolicySchema.default("skip"),
  silentNoReply: z.boolean().default(true),
  maxRuns: positiveInteger.optional().catch(undefined),
  completedRuns: nonnegativeInteger,
  consecutiveFailures: nonnegativeInteger,
  runNumber: nonnegativeInteger,
  checkedThrough: finiteEpochMs,
  nextRunAt: finiteEpochMs.nullable(),
  lastRunAt: finiteEpochMs.optional().catch(undefined),
  lastRunStatus: scheduleRunStatusSchema.optional().catch(undefined),
  createdBy: nonblankString.max(256),
  createdAt: finiteEpochMs,
  updatedAt: finiteEpochMs,
  hostId: nonblankString.max(256).optional().catch(undefined),
});

export const scheduleRunRecordSchema: z.ZodType<ScheduleRunRecord> = z.object({
  runId: nonblankString.max(128),
  runNumber: positiveInteger,
  scheduleId: scheduleIdSchema,
  triggerKind: scheduleRunTriggerKindSchema,
  scheduledFor: finiteEpochMs,
  startedAt: finiteEpochMs,
  finishedAt: finiteEpochMs.optional().catch(undefined),
  status: scheduleRunStatusSchema,
  occurrenceCount: positiveInteger.optional().catch(undefined),
  deliveryRef: scheduleDeliveryRefSchema.optional().catch(undefined),
  summary: z.string().max(4_096).optional().catch(undefined),
  error: z.string().max(2_048).optional().catch(undefined),
});

export const threadScheduleRefSchema = z.object({
  scheduleId: scheduleIdSchema,
  runId: nonblankString.max(128),
  runNumber: positiveInteger,
});

export const schedulesListParamsSchema = z.strictObject({
  targetThreadId: hostThreadIdSchema.optional(),
  roomId: groupRoomIdSchema.optional(),
  status: scheduleStatusSchema.optional(),
});
export type SchedulesListParams = z.infer<typeof schedulesListParamsSchema>;

export const schedulesListResultSchema = z.object({
  schedules: z.array(scheduleRecordSchema),
});
export type SchedulesListResult = z.infer<typeof schedulesListResultSchema>;

export const schedulesGetParamsSchema = z.strictObject({
  id: scheduleIdSchema,
});
export type SchedulesGetParams = z.infer<typeof schedulesGetParamsSchema>;

export const schedulesGetResultSchema = z.object({
  schedule: scheduleRecordSchema.nullable(),
});
export type SchedulesGetResult = z.infer<typeof schedulesGetResultSchema>;

export const schedulesCreateParamsSchema = z.strictObject({
  name: scheduleNameSchema,
  prompt: schedulePromptSchema,
  trigger: validatedScheduleTriggerSchema,
  target: scheduleTargetSchema,
  enabled: z.boolean().optional(),
  busyPolicy: scheduleBusyPolicySchema.optional(),
  misfirePolicy: scheduleMisfirePolicySchema.optional(),
  silentNoReply: z.boolean().optional(),
  maxRuns: positiveInteger.optional(),
  createdBy: nonblankString.max(256).optional(),
});
export type SchedulesCreateParams = z.infer<typeof schedulesCreateParamsSchema>;

export const schedulesCreateResultSchema = z.object({
  schedule: scheduleRecordSchema,
});
export type SchedulesCreateResult = z.infer<typeof schedulesCreateResultSchema>;

export const schedulesUpdateParamsSchema = z.strictObject({
  id: scheduleIdSchema,
  name: scheduleNameSchema.optional(),
  prompt: schedulePromptSchema.optional(),
  trigger: validatedScheduleTriggerSchema.optional(),
  target: scheduleTargetSchema.optional(),
  enabled: z.boolean().optional(),
  busyPolicy: scheduleBusyPolicySchema.optional(),
  misfirePolicy: scheduleMisfirePolicySchema.optional(),
  silentNoReply: z.boolean().optional(),
  maxRuns: positiveInteger.nullable().optional(),
});
export type SchedulesUpdateParams = z.infer<typeof schedulesUpdateParamsSchema>;

export const schedulesUpdateResultSchema = z.object({
  schedule: scheduleRecordSchema,
});
export type SchedulesUpdateResult = z.infer<typeof schedulesUpdateResultSchema>;

export const schedulesDeleteParamsSchema = z.strictObject({
  id: scheduleIdSchema,
});
export type SchedulesDeleteParams = z.infer<typeof schedulesDeleteParamsSchema>;

export const schedulesDeleteResultSchema = z.object({
  deleted: z.boolean(),
});
export type SchedulesDeleteResult = z.infer<typeof schedulesDeleteResultSchema>;

export const schedulesPauseParamsSchema = z.strictObject({
  id: scheduleIdSchema,
});
export type SchedulesPauseParams = z.infer<typeof schedulesPauseParamsSchema>;

export const schedulesPauseResultSchema = z.object({
  schedule: scheduleRecordSchema,
});
export type SchedulesPauseResult = z.infer<typeof schedulesPauseResultSchema>;

export const schedulesResumeParamsSchema = z.strictObject({
  id: scheduleIdSchema,
});
export type SchedulesResumeParams = z.infer<typeof schedulesResumeParamsSchema>;

export const schedulesResumeResultSchema = z.object({
  schedule: scheduleRecordSchema,
});
export type SchedulesResumeResult = z.infer<typeof schedulesResumeResultSchema>;

export const schedulesRunNowParamsSchema = z.strictObject({
  id: scheduleIdSchema,
});
export type SchedulesRunNowParams = z.infer<typeof schedulesRunNowParamsSchema>;

export const schedulesRunNowResultSchema = z.object({
  runId: nonblankString.max(128),
  runNumber: positiveInteger,
  status: scheduleRunStatusSchema,
});
export type SchedulesRunNowResult = z.infer<typeof schedulesRunNowResultSchema>;

export const schedulesRunsListParamsSchema = z.strictObject({
  scheduleId: scheduleIdSchema,
  limit: positiveInteger.max(500).optional(),
});
export type SchedulesRunsListParams = z.infer<typeof schedulesRunsListParamsSchema>;

export const schedulesRunsListResultSchema = z.object({
  runs: z.array(scheduleRunRecordSchema),
});
export type SchedulesRunsListResult = z.infer<typeof schedulesRunsListResultSchema>;

export const schedulesResetBindingParamsSchema = z.strictObject({
  id: scheduleIdSchema,
});
export type SchedulesResetBindingParams = z.infer<typeof schedulesResetBindingParamsSchema>;

export const schedulesResetBindingResultSchema = z.object({
  schedule: scheduleRecordSchema,
});
export type SchedulesResetBindingResult = z.infer<typeof schedulesResetBindingResultSchema>;
