import { z } from "zod";
import { groupMemberIdSchema, groupRoomIdSchema } from "./group-chat.js";
export {
  GROUPS_SCHEDULES_CREATE_METHOD,
  GROUPS_SCHEDULES_DELETE_METHOD,
  GROUPS_SCHEDULES_LIST_METHOD,
  GROUPS_SCHEDULES_LOGS_METHOD,
  GROUPS_SCHEDULES_RPC_METHODS,
  GROUPS_SCHEDULES_RUN_METHOD,
  GROUPS_SCHEDULES_UPDATE_METHOD,
  type GroupsSchedulesRpcMethod,
} from "./group-chat-pure.js";

export const GROUP_SCHEDULE_MIN_INTERVAL_MINUTES = 1;
export const GROUP_SCHEDULE_MAX_INTERVAL_MINUTES = 7 * 24 * 60; // 7 days
export const GROUP_SCHEDULE_NAME_MAX_LENGTH = 80;
export const GROUP_SCHEDULE_PROMPT_MAX_LENGTH = 4_000;
export const GROUP_SCHEDULE_MAX_PER_MEMBER = 20;
export const GROUP_SCHEDULE_MAX_LOGS_PER_ROOM = 200;

export interface ParsedGroupCron {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domRestricted: boolean;
  readonly dowRestricted: boolean;
}

function parseCronField(
  raw: string,
  min: number,
  max: number,
  normalize?: (value: number) => number,
): { values: Set<number>; wildcard: boolean } | null {
  const field = raw.trim();
  if (!field) return null;
  const wildcard = field === "*";
  const values = new Set<number>();

  for (const part of field.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) return null;

    const slashParts = trimmed.split("/");
    if (slashParts.length > 2) return null;
    const rangeExpr = slashParts[0]!;
    const step = slashParts.length === 2 ? Number(slashParts[1]) : 1;
    if (!Number.isInteger(step) || step < 1 || step > max - min + 1) return null;

    let start: number;
    let end: number;
    if (rangeExpr === "*") {
      start = min;
      end = max;
    } else if (rangeExpr.includes("-")) {
      const bounds = rangeExpr.split("-");
      if (bounds.length !== 2 || !/^\d+$/u.test(bounds[0]!) || !/^\d+$/u.test(bounds[1]!)) {
        return null;
      }
      start = Number(bounds[0]);
      end = Number(bounds[1]);
      if (start < min || end > max || start > end) return null;
    } else {
      if (!/^\d+$/u.test(rangeExpr)) return null;
      start = Number(rangeExpr);
      end = slashParts.length === 2 ? max : start;
      if (start < min || start > max) return null;
    }

    for (let value = start; value <= end; value += step) {
      values.add(normalize ? normalize(value) : value);
    }
  }

  return values.size > 0 ? { values, wildcard } : null;
}

/**
 * Parse a standard 5-field cron expression (`minute hour day-of-month month day-of-week`).
 * Supports `*`, `*\/n`, `a`, `a-b`, `a-b/n`, comma-separated lists, and `0` or `7` for Sunday.
 */
export function parseGroupCronExpression(expression: string): ParsedGroupCron | null {
  const fields = expression.trim().split(/\s+/u);
  if (fields.length !== 5) return null;

  const minutes = parseCronField(fields[0]!, 0, 59);
  const hours = parseCronField(fields[1]!, 0, 23);
  const daysOfMonth = parseCronField(fields[2]!, 1, 31);
  const months = parseCronField(fields[3]!, 1, 12);
  const daysOfWeek = parseCronField(fields[4]!, 0, 7, (v) => (v === 7 ? 0 : v));

  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) return null;
  return {
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: daysOfMonth.values,
    months: months.values,
    daysOfWeek: daysOfWeek.values,
    domRestricted: !daysOfMonth.wildcard,
    dowRestricted: !daysOfWeek.wildcard,
  };
}

function matchesCronDay(cron: ParsedGroupCron, date: Date): boolean {
  const domMatch = cron.daysOfMonth.has(date.getDate());
  const dowMatch = cron.daysOfWeek.has(date.getDay());
  if (cron.domRestricted && cron.dowRestricted) return domMatch || dowMatch;
  if (cron.domRestricted) return domMatch;
  if (cron.dowRestricted) return dowMatch;
  return true;
}

/**
 * Compute the next local execution timestamp (epoch ms) strictly after `afterMs`.
 * Looks ahead up to 4 years (covering leap-year Feb 29 schedules) and returns `undefined`
 * when disabled or when no valid future trigger exists.
 */
export function computeNextGroupScheduleRunAt(
  schedule: {
    readonly enabled: boolean;
    readonly kind: "interval" | "cron";
    readonly intervalMinutes?: number | undefined;
    readonly cronExpr?: string | undefined;
  },
  afterMs: number,
): number | undefined {
  if (!schedule.enabled) return undefined;

  if (schedule.kind === "interval") {
    const minutes = schedule.intervalMinutes;
    if (
      typeof minutes !== "number" ||
      !Number.isInteger(minutes) ||
      minutes < GROUP_SCHEDULE_MIN_INTERVAL_MINUTES ||
      minutes > GROUP_SCHEDULE_MAX_INTERVAL_MINUTES
    ) {
      return undefined;
    }
    return afterMs + minutes * 60_000;
  }

  if (typeof schedule.cronExpr !== "string") return undefined;
  const cron = parseGroupCronExpression(schedule.cronExpr);
  if (!cron) return undefined;

  // Start at the next whole minute strictly after `afterMs` using monotonic epoch math
  // so DST fall-back ambiguity can never jump the candidate backward into the past.
  const advanceMonotonic = (currentMs: number, proposed: Date): number => {
    const proposedMs = proposed.getTime();
    return proposedMs > currentMs ? proposedMs : currentMs + 60_000;
  };
  let candidateMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;

  const limitMs = afterMs + 4 * 366 * 24 * 60 * 60_000;
  let guard = 0;
  while (candidateMs <= limitMs && guard++ < 600_000) {
    const candidate = new Date(candidateMs);
    if (!cron.months.has(candidate.getMonth() + 1)) {
      candidate.setMonth(candidate.getMonth() + 1, 1);
      candidate.setHours(0, 0, 0, 0);
      candidateMs = advanceMonotonic(candidateMs, candidate);
      continue;
    }
    if (!matchesCronDay(cron, candidate)) {
      candidate.setDate(candidate.getDate() + 1);
      candidate.setHours(0, 0, 0, 0);
      candidateMs = advanceMonotonic(candidateMs, candidate);
      continue;
    }
    if (!cron.hours.has(candidate.getHours())) {
      candidate.setHours(candidate.getHours() + 1, 0, 0, 0);
      candidateMs = advanceMonotonic(candidateMs, candidate);
      continue;
    }
    if (!cron.minutes.has(candidate.getMinutes())) {
      candidateMs += 60_000;
      continue;
    }
    return candidateMs;
  }
  return undefined;
}

const nonblankNameSchema = z.string().trim().min(1).max(GROUP_SCHEDULE_NAME_MAX_LENGTH);
const nonblankPromptSchema = z.string().trim().min(1).max(GROUP_SCHEDULE_PROMPT_MAX_LENGTH);
const cronExprSchema = z
  .string()
  .trim()
  .min(9)
  .max(100)
  .refine((value) => parseGroupCronExpression(value) !== null, {
    message: "Invalid 5-field cron expression (expected: minute hour day month weekday)",
  });

export const groupScheduleIdSchema = z.string().trim().min(1).max(128);
export const groupScheduleKindSchema = z.enum(["interval", "cron"]);
export const groupScheduleVisibilitySchema = z.enum(["public", "private"]);
export const groupScheduleRunStatusSchema = z.enum(["ok", "skipped_busy", "error"]);
export const groupScheduleTriggerSchema = z.enum(["timer", "manual"]);

export const groupMemberScheduleSchema = z
  .object({
    scheduleId: groupScheduleIdSchema,
    roomId: groupRoomIdSchema,
    memberId: groupMemberIdSchema,
    name: nonblankNameSchema,
    prompt: nonblankPromptSchema,
    kind: groupScheduleKindSchema,
    intervalMinutes: z
      .number()
      .int()
      .min(GROUP_SCHEDULE_MIN_INTERVAL_MINUTES)
      .max(GROUP_SCHEDULE_MAX_INTERVAL_MINUTES)
      .optional(),
    cronExpr: cronExprSchema.optional(),
    enabled: z.boolean(),
    skipIfBusy: z.boolean().default(true),
    visibility: groupScheduleVisibilitySchema.default("public"),
    lastRunAt: z.number().int().nonnegative().optional(),
    lastRunStatus: groupScheduleRunStatusSchema.optional(),
    lastRunError: z.string().max(1000).optional(),
    nextRunAt: z.number().int().nonnegative().optional(),
    runCount: z.number().int().nonnegative().default(0),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .superRefine((value, ctx) => {
    if (value.kind === "interval" && value.intervalMinutes === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["intervalMinutes"],
        message: "intervalMinutes is required when kind is 'interval'",
      });
    }
    if (value.kind === "cron" && value.cronExpr === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["cronExpr"],
        message: "cronExpr is required when kind is 'cron'",
      });
    }
  });

export const groupScheduleRunLogSchema = z.object({
  runId: z.string().trim().min(1).max(128),
  scheduleId: groupScheduleIdSchema,
  roomId: groupRoomIdSchema,
  memberId: groupMemberIdSchema,
  scheduleName: z.string().max(GROUP_SCHEDULE_NAME_MAX_LENGTH),
  trigger: groupScheduleTriggerSchema,
  startedAt: z.number().int().nonnegative(),
  finishedAt: z.number().int().nonnegative(),
  status: groupScheduleRunStatusSchema,
  messageSeq: z.number().int().positive().optional(),
  error: z.string().max(1000).optional(),
});

export const groupsSchedulesListParamsSchema = z.strictObject({
  roomId: groupRoomIdSchema,
  memberId: groupMemberIdSchema.optional(),
});
export const groupsSchedulesListResultSchema = z.object({
  schedules: z.array(groupMemberScheduleSchema),
});

export const groupsSchedulesCreateParamsSchema = z
  .strictObject({
    roomId: groupRoomIdSchema,
    memberId: groupMemberIdSchema,
    name: nonblankNameSchema,
    prompt: nonblankPromptSchema,
    kind: groupScheduleKindSchema,
    intervalMinutes: z
      .number()
      .int()
      .min(GROUP_SCHEDULE_MIN_INTERVAL_MINUTES)
      .max(GROUP_SCHEDULE_MAX_INTERVAL_MINUTES)
      .optional(),
    cronExpr: cronExprSchema.optional(),
    enabled: z.boolean().optional(),
    skipIfBusy: z.boolean().optional(),
    visibility: groupScheduleVisibilitySchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.kind === "interval" && value.intervalMinutes === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["intervalMinutes"],
        message: "intervalMinutes is required when kind is 'interval'",
      });
    }
    if (value.kind === "cron" && value.cronExpr === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["cronExpr"],
        message: "cronExpr is required when kind is 'cron'",
      });
    }
  });
export const groupsSchedulesCreateResultSchema = z.object({
  schedule: groupMemberScheduleSchema,
});

export const groupsSchedulesUpdateParamsSchema = z.strictObject({
  roomId: groupRoomIdSchema,
  scheduleId: groupScheduleIdSchema,
  name: nonblankNameSchema.optional(),
  prompt: nonblankPromptSchema.optional(),
  kind: groupScheduleKindSchema.optional(),
  intervalMinutes: z
    .number()
    .int()
    .min(GROUP_SCHEDULE_MIN_INTERVAL_MINUTES)
    .max(GROUP_SCHEDULE_MAX_INTERVAL_MINUTES)
    .optional(),
  cronExpr: cronExprSchema.optional(),
  enabled: z.boolean().optional(),
  skipIfBusy: z.boolean().optional(),
  visibility: groupScheduleVisibilitySchema.optional(),
});
export const groupsSchedulesUpdateResultSchema = z.object({
  schedule: groupMemberScheduleSchema,
});

export const groupsSchedulesDeleteParamsSchema = z.strictObject({
  roomId: groupRoomIdSchema,
  scheduleId: groupScheduleIdSchema,
});
export const groupsSchedulesDeleteResultSchema = z.object({
  deleted: z.boolean(),
});

export const groupsSchedulesRunParamsSchema = z.strictObject({
  roomId: groupRoomIdSchema,
  scheduleId: groupScheduleIdSchema,
});
export const groupsSchedulesRunResultSchema = z.object({
  schedule: groupMemberScheduleSchema,
  log: groupScheduleRunLogSchema,
});

export const groupsSchedulesLogsParamsSchema = z.strictObject({
  roomId: groupRoomIdSchema,
  scheduleId: groupScheduleIdSchema.optional(),
  memberId: groupMemberIdSchema.optional(),
  limit: z.number().int().min(1).max(200).optional(),
});
export const groupsSchedulesLogsResultSchema = z.object({
  logs: z.array(groupScheduleRunLogSchema),
});

export type GroupMemberSchedule = z.infer<typeof groupMemberScheduleSchema>;
export type GroupScheduleRunLog = z.infer<typeof groupScheduleRunLogSchema>;
export type GroupScheduleKind = z.infer<typeof groupScheduleKindSchema>;
export type GroupScheduleVisibility = z.infer<typeof groupScheduleVisibilitySchema>;
export type GroupScheduleRunStatus = z.infer<typeof groupScheduleRunStatusSchema>;
export type GroupScheduleTrigger = z.infer<typeof groupScheduleTriggerSchema>;
export type GroupsSchedulesListParams = z.infer<typeof groupsSchedulesListParamsSchema>;
export type GroupsSchedulesListResult = z.infer<typeof groupsSchedulesListResultSchema>;
export type GroupsSchedulesCreateParams = z.infer<typeof groupsSchedulesCreateParamsSchema>;
export type GroupsSchedulesCreateResult = z.infer<typeof groupsSchedulesCreateResultSchema>;
export type GroupsSchedulesUpdateParams = z.infer<typeof groupsSchedulesUpdateParamsSchema>;
export type GroupsSchedulesUpdateResult = z.infer<typeof groupsSchedulesUpdateResultSchema>;
export type GroupsSchedulesDeleteParams = z.infer<typeof groupsSchedulesDeleteParamsSchema>;
export type GroupsSchedulesDeleteResult = z.infer<typeof groupsSchedulesDeleteResultSchema>;
export type GroupsSchedulesRunParams = z.infer<typeof groupsSchedulesRunParamsSchema>;
export type GroupsSchedulesRunResult = z.infer<typeof groupsSchedulesRunResultSchema>;
export type GroupsSchedulesLogsParams = z.infer<typeof groupsSchedulesLogsParamsSchema>;
export type GroupsSchedulesLogsResult = z.infer<typeof groupsSchedulesLogsResultSchema>;
