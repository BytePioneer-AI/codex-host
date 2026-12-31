import path from "node:path";
import type { Readable } from "node:stream";
import {
  SCHEDULE_MAX_PROMPT_BYTES,
  SCHEDULE_MIN_INTERVAL_MINUTES,
  groupRoomIdSchema,
  harnessIdSchema,
  harnessPermissionModeIdSchema,
  harnessThinkingOptionIdSchema,
  hostThreadIdSchema,
  isValidIanaTimezone,
  parseZonedIsoTimestamp,
  roleModelSchema,
  roleSlugSchema,
  sameNewThreadCreationConfig,
  scheduleBusyPolicySchema,
  scheduleIdSchema,
  scheduleNameSchema,
  schedulePromptSchema,
  scheduleStatusSchema,
  scheduleUtf8ByteLength,
  schedulesCreateResultSchema,
  schedulesDeleteResultSchema,
  schedulesGetResultSchema,
  schedulesListParamsSchema,
  schedulesListResultSchema,
  schedulesPauseResultSchema,
  schedulesResetBindingResultSchema,
  schedulesResumeResultSchema,
  schedulesRunNowResultSchema,
  schedulesRunsListParamsSchema,
  schedulesRunsListResultSchema,
  schedulesUpdateResultSchema,
  validateScheduleTrigger,
  validatedScheduleTriggerSchema,
  type GroupRoom,
  type HarnessId,
  type HostThreadId,
  type ScheduleRecord,
  type ScheduleRunRecord,
  type ScheduleTarget,
  type ScheduleTrigger,
  type SchedulesUpdateParams,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import { parseDelegationArguments, parseDelegationRoleSlug } from "./delegation-cli-options.js";
import { resolveCliTextInput } from "./delegation-cli-text-input.js";
import { DelegationControlError, type DelegationCallerAuthContext } from "./delegation-types.js";
import { clientOrigin } from "./external-client-origin.js";
import { LOCAL_CLI_CLIENT_NAME } from "./external-clients.js";
import type { ScheduleRpc } from "./schedule-requests.js";

export const SCHEDULE_CLI_LIST = "/v1/schedule/list";
export const SCHEDULE_CLI_GET = "/v1/schedule/get";
export const SCHEDULE_CLI_RUNS = "/v1/schedule/runs";
export const SCHEDULE_CLI_CREATE = "/v1/schedule/create";
export const SCHEDULE_CLI_UPDATE = "/v1/schedule/update";
export const SCHEDULE_CLI_PAUSE = "/v1/schedule/pause";
export const SCHEDULE_CLI_RESUME = "/v1/schedule/resume";
export const SCHEDULE_CLI_DELETE = "/v1/schedule/delete";
export const SCHEDULE_CLI_RUN = "/v1/schedule/run";
export const SCHEDULE_CLI_RESET_BINDING = "/v1/schedule/reset-binding";

export const SCHEDULE_CLI_READ_ROUTES = [
  SCHEDULE_CLI_LIST,
  SCHEDULE_CLI_GET,
  SCHEDULE_CLI_RUNS,
] as const;

export const SCHEDULE_CLI_ROUTES = [
  ...SCHEDULE_CLI_READ_ROUTES,
  SCHEDULE_CLI_CREATE,
  SCHEDULE_CLI_UPDATE,
  SCHEDULE_CLI_PAUSE,
  SCHEDULE_CLI_RESUME,
  SCHEDULE_CLI_DELETE,
  SCHEDULE_CLI_RUN,
  SCHEDULE_CLI_RESET_BINDING,
] as const;

export interface ScheduleCliThreadMeta {
  readonly cwd?: string | undefined;
  readonly title?: string | undefined;
  readonly harnessId?: string | undefined;
}

export interface ScheduleCliGroupSummary {
  readonly roomId: string;
  readonly name: string;
}

export interface ScheduleCliApi {
  readonly engine: ScheduleRpc;
  isScheduleOriginatedTurn(threadId: string): boolean;
  activeNativeThreadIds(): readonly string[];
  listActiveGroupRoomsForThread(threadId: string): Promise<readonly ScheduleCliGroupSummary[]>;
  getGroupRoom(roomId: string): Promise<GroupRoom | null>;
  getThreadMeta(threadId: string): Promise<ScheduleCliThreadMeta | null>;
  now?(): number;
}

const MIN_ONCE_DELAY_MS = 60_000;

const invalid = (message: string, details?: Record<string, unknown>) =>
  new DelegationControlError("INVALID_ARGUMENT", message, details);

const forbidden = (message: string, details?: Record<string, unknown>) =>
  new DelegationControlError("FORBIDDEN", message, details);

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  "0": 0,
  "7": 0,
  sun: 0,
  sunday: 0,
  "1": 1,
  mon: 1,
  monday: 1,
  "2": 2,
  tue: 2,
  tues: 2,
  tuesday: 2,
  "3": 3,
  wed: 3,
  wednesday: 3,
  "4": 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  thursday: 4,
  "5": 5,
  fri: 5,
  friday: 5,
  "6": 6,
  sat: 6,
  saturday: 6,
};

function defaultTimezone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function normalizeScheduleThreadId(raw: string): HostThreadId {
  const prefix = "codex://threads/";
  const normalized = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
  if (!normalized || normalized.includes("/") || normalized.includes("?")) {
    throw invalid("Thread identifier is invalid");
  }
  const parsed = hostThreadIdSchema.safeParse(normalized);
  if (!parsed.success) throw invalid("Thread identifier is invalid");
  return parsed.data;
}

/** Parse compound duration expressions such as `5m`, `30m`, `2h`, `1d`, `1h30m` into milliseconds. */
export function parseScheduleDurationMs(raw: string, flagName: string): number {
  const trimmed = raw.trim();
  if (!trimmed || !/^(?:\d+(?:d|h|m|s))+$/iu.test(trimmed)) {
    throw invalid(`${flagName} must be a duration such as 5m, 30m, 2h, 1d, or 1h30m`);
  }
  const tokenPattern = /(\d+)(d|h|m|s)/giu;
  let totalMs = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(trimmed)) !== null) {
    const amount = Number(match[1]);
    const unit = match[2]!.toLowerCase();
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw invalid(`${flagName} duration must be positive`);
    }
    const multiplier =
      unit === "d" ? 86_400_000 : unit === "h" ? 3_600_000 : unit === "m" ? 60_000 : 1_000;
    totalMs += amount * multiplier;
    if (!Number.isSafeInteger(totalMs)) {
      throw invalid(`${flagName} duration is too large`);
    }
  }
  if (totalMs <= 0) {
    throw invalid(`${flagName} duration must be positive`);
  }
  return totalMs;
}

function parseTimeOfDay(raw: string, flagName: string): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/u.exec(raw.trim());
  if (!match) throw invalid(`${flagName} time must be HH:MM (24-hour)`);
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw invalid(`${flagName} time must be a valid 24-hour HH:MM value`);
  }
  return { hour, minute };
}

function parseWeeklyTrigger(raw: string, timezone: string): ScheduleTrigger {
  const atIndex = raw.indexOf("@");
  if (atIndex <= 0 || atIndex === raw.length - 1 || raw.indexOf("@", atIndex + 1) !== -1) {
    throw invalid("--weekly must use <days@HH:MM>, e.g. mon,wed,fri@09:30 or mon-fri@09:00");
  }
  const daysRaw = raw.slice(0, atIndex).trim();
  const timeRaw = raw.slice(atIndex + 1).trim();
  const { hour, minute } = parseTimeOfDay(timeRaw, "--weekly");
  const weekdays = new Set<number>();
  for (const segment of daysRaw.split(",")) {
    const trimmed = segment.trim().toLowerCase();
    if (!trimmed) throw invalid("--weekly contains an empty weekday entry");
    if (trimmed.includes("-")) {
      const parts = trimmed.split("-");
      if (parts.length !== 2) throw invalid(`Invalid weekday range '${segment}' in --weekly`);
      const start = WEEKDAY_MAP[parts[0]!.trim()];
      const rawEndToken = parts[1]!.trim();
      const end = WEEKDAY_MAP[rawEndToken];
      if (start === undefined || end === undefined) {
        throw invalid(`Unknown weekday in --weekly range '${segment}'`);
      }
      const effectiveEnd =
        (rawEndToken === "sun" || rawEndToken === "sunday" || rawEndToken === "7") && start > 0
          ? 7
          : end;
      if (start > effectiveEnd) {
        throw invalid(`Invalid weekday range '${segment}' in --weekly`);
      }
      for (let d = start; d <= effectiveEnd; d += 1) {
        weekdays.add(d === 7 ? 0 : d);
      }
    } else {
      const day = WEEKDAY_MAP[trimmed];
      if (day === undefined) throw invalid(`Unknown weekday '${segment}' in --weekly`);
      weekdays.add(day);
    }
  }
  if (weekdays.size === 0) throw invalid("--weekly requires at least one weekday");
  return {
    kind: "weekly",
    weekdays: [...weekdays].sort((a, b) => a - b),
    hour,
    minute,
    timezone,
  };
}

const scheduleReplaceChains = new WeakMap<object, Map<string, Promise<void>>>();

function serializeScheduleReplace<T>(
  engine: object,
  key: string,
  operation: () => Promise<T>,
): Promise<T> {
  let chains = scheduleReplaceChains.get(engine);
  if (!chains) {
    chains = new Map();
    scheduleReplaceChains.set(engine, chains);
  }
  const previous = chains.get(key) ?? Promise.resolve();
  const next = previous.then(operation);
  const settled = next.then(
    () => {
      if (chains.get(key) === settled) chains.delete(key);
    },
    () => {
      if (chains.get(key) === settled) chains.delete(key);
    },
  );
  chains.set(key, settled);
  return next;
}

function parseAtTrigger(raw: string, timezone: string): ScheduleTrigger {
  const trimmed = raw.trim();
  if (
    !/^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/iu.test(
      trimmed,
    )
  ) {
    throw invalid("--at must be an ISO-8601 timestamp (e.g. 2026-12-25T09:00:00Z)");
  }
  const runAt = parseZonedIsoTimestamp(trimmed, timezone);
  if (runAt === null) {
    throw invalid("--at must be a valid ISO-8601 timestamp");
  }
  return { kind: "once", runAt, timezone };
}

function parseEveryTrigger(raw: string, timezone: string): ScheduleTrigger {
  const ms = parseScheduleDurationMs(raw, "--every");
  if (ms % 60_000 !== 0) {
    throw invalid("--every must be a whole number of minutes (e.g. 5m, 30m, 1h, 1d)");
  }
  const intervalMinutes = ms / 60_000;
  if (intervalMinutes < SCHEDULE_MIN_INTERVAL_MINUTES) {
    throw invalid(`--every must be at least ${SCHEDULE_MIN_INTERVAL_MINUTES} minutes`);
  }
  return { kind: "every", intervalMinutes, timezone };
}

function parseTriggerOptions(options: ReadonlyMap<string, string>): {
  readonly trigger?: ScheduleTrigger;
  readonly triggerDelayMs?: number;
  readonly timezone?: string;
} {
  const rawTz = options.get("--tz");
  if (rawTz !== undefined && !isValidIanaTimezone(rawTz)) {
    throw invalid(`Invalid IANA timezone: ${rawTz}`);
  }
  const triggerFlags = ["--at", "--in", "--every", "--daily", "--weekly", "--cron"] as const;
  const present = triggerFlags.filter((flag) => options.has(flag));
  if (present.length > 1) {
    throw invalid(`Trigger options are mutually exclusive: ${present.join(", ")}`);
  }
  if (present.length === 0) {
    return rawTz !== undefined ? { timezone: rawTz } : {};
  }
  const timezone = rawTz ?? defaultTimezone();
  const flag = present[0]!;
  const raw = options.get(flag)!;
  if (flag === "--in") {
    const delayMs = parseScheduleDurationMs(raw, "--in");
    if (delayMs < MIN_ONCE_DELAY_MS) {
      throw invalid("--in must be at least 1 minute (e.g. 1m, 5m, 30m, 2h)");
    }
    return { triggerDelayMs: delayMs, timezone };
  }
  let trigger: ScheduleTrigger;
  if (flag === "--at") {
    trigger = parseAtTrigger(raw, timezone);
  } else if (flag === "--every") {
    trigger = parseEveryTrigger(raw, timezone);
  } else if (flag === "--daily") {
    const { hour, minute } = parseTimeOfDay(raw, "--daily");
    trigger = { kind: "daily", hour, minute, timezone };
  } else if (flag === "--weekly") {
    trigger = parseWeeklyTrigger(raw, timezone);
  } else {
    const expression = raw.trim();
    if (!expression) throw invalid("--cron requires a 5-field cron expression");
    trigger = { kind: "cron", expression, timezone };
  }
  const check = validateScheduleTrigger(trigger);
  if (!check.ok) throw invalid(check.message);
  return { trigger };
}

function parseOptionalBoolean(
  options: ReadonlyMap<string, string>,
  flag: string,
): boolean | undefined {
  const raw = options.get(flag);
  if (raw === undefined) return undefined;
  if (raw !== "true" && raw !== "false") {
    throw invalid(`${flag} must be true or false`);
  }
  return raw === "true";
}

function parsePositiveInt(raw: string, flag: string, maximum?: number): number {
  const value = /^[0-9]+$/u.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < 1 || (maximum !== undefined && value > maximum)) {
    throw invalid(
      `${flag} must be a positive integer${maximum !== undefined ? ` no greater than ${maximum}` : ""}`,
    );
  }
  return value;
}

function parseFormat(options: ReadonlyMap<string, string>): "json" | "compact" | "text" {
  const format = options.get("--format") ?? "json";
  if (format !== "json" && format !== "compact" && format !== "text") {
    throw invalid("--format must be json, compact or text");
  }
  return format;
}

function assertAllowedOptions(
  options: ReadonlyMap<string, string>,
  allowed: ReadonlySet<string>,
): void {
  for (const option of options.keys()) {
    if (option !== "--format" && !allowed.has(option)) {
      throw invalid(`Unknown option '${option}'`);
    }
  }
}

function renderOutput(format: "json" | "compact" | "text", output: unknown, text: string): string {
  return `${format === "text" ? text : JSON.stringify(output, null, format === "json" ? 2 : 0)}\n`;
}

function resolveAgentThreadId(
  api: Pick<ScheduleCliApi, "activeNativeThreadIds">,
  auth: Extract<DelegationCallerAuthContext, { kind: "agent" }>,
  callerThreadId: unknown,
): string {
  let threadId = auth.boundThreadId;
  if (!threadId && typeof callerThreadId === "string") {
    const activeNative = api.activeNativeThreadIds();
    if (activeNative.length > 1) {
      throw forbidden(
        "Multiple native Codex Threads are active; schedule operations require an unambiguous Thread identity",
      );
    }
    if (activeNative.length === 1 && activeNative[0] === callerThreadId) {
      threadId = callerThreadId;
    }
  }
  if (!threadId) {
    throw forbidden("Schedule operations from a managed session require an active Thread identity");
  }
  return threadId;
}

function assertNotScheduledTurn(api: ScheduleCliApi, agentThreadId: string): void {
  if (api.isScheduleOriginatedTurn(agentThreadId)) {
    throw forbidden("Scheduled runs cannot create or modify schedules");
  }
}

/** Deterministic target identity used by `--replace` idempotent upsert matching. */
export function scheduleTargetKey(target: ScheduleTarget): string {
  if (target.kind === "thread") return `thread:${target.threadId}`;
  if (target.kind === "group") return `group:${target.roomId}`;
  return `new:${target.sessionMode}:${target.cwd}:${target.harnessId ?? target.roleSlug ?? ""}`;
}

function canAgentMutateSchedule(
  schedule: ScheduleRecord,
  agentThreadId: string,
  activeRoomIds: ReadonlySet<string>,
): boolean {
  if (schedule.createdBy === agentThreadId) return true;
  if (schedule.target.kind === "thread" && schedule.target.threadId === agentThreadId) return true;
  if (schedule.target.kind === "new_thread" && schedule.target.boundThreadId === agentThreadId) {
    return true;
  }
  if (schedule.target.kind === "group" && activeRoomIds.has(schedule.target.roomId)) return true;
  return false;
}

async function assertAgentCanMutateSchedule(
  api: ScheduleCliApi,
  agentThreadId: string,
  schedule: ScheduleRecord,
): Promise<void> {
  const activeRooms = await api.listActiveGroupRoomsForThread(agentThreadId);
  const activeRoomIds = new Set(activeRooms.map((room) => room.roomId));
  if (!canAgentMutateSchedule(schedule, agentThreadId, activeRoomIds)) {
    throw forbidden(
      "Managed sessions can only modify schedules they created or that target their own Thread or active Group Room",
    );
  }
}

function resolveGroupMentions(
  room: GroupRoom,
  toTokens: readonly string[],
): {
  readonly mentionMode: "room_default" | "members" | "all";
  readonly targetMemberIds?: string[];
} {
  if (toTokens.length === 0) {
    return { mentionMode: "room_default" };
  }
  const hasAll = toTokens.some((token) => token.trim().toLowerCase() === "@all");
  if (hasAll) {
    if (toTokens.length > 1) {
      throw invalid("--to @all cannot be combined with specific member targets");
    }
    return { mentionMode: "all" };
  }
  const activeMembers = room.members.filter((member) => member.status === "active");
  const resolvedIds: string[] = [];
  const seen = new Set<string>();
  for (const rawToken of toTokens) {
    const trimmed = rawToken.trim();
    if (!trimmed) throw invalid("--to target must not be empty");
    const stripped = trimmed.startsWith("@") ? trimmed.slice(1).trim() : trimmed;
    if (!stripped) throw invalid("--to target must not be empty");
    const lower = stripped.toLowerCase();

    let matched =
      (!trimmed.startsWith("@")
        ? activeMembers.find((member) => member.memberId === stripped)
        : undefined) ?? activeMembers.find((member) => member.handle.toLowerCase() === lower);

    if (!matched) {
      const byDisplayName = activeMembers.filter(
        (member) => member.displayName.toLowerCase() === lower,
      );
      if (byDisplayName.length > 1) {
        throw invalid(
          `Ambiguous --to target '${rawToken}'; multiple active members share that display name, use @handle or memberId`,
        );
      }
      matched = byDisplayName[0];
    }
    if (!matched) {
      throw invalid(`Unknown active group member '${rawToken}' in room ${room.roomId}`);
    }
    if (!seen.has(matched.memberId)) {
      seen.add(matched.memberId);
      resolvedIds.push(matched.memberId);
    }
  }
  return { mentionMode: "members", targetMemberIds: resolvedIds };
}

const cliTargetSpecSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("current") }),
  z.strictObject({ kind: z.literal("thread"), threadId: hostThreadIdSchema }),
  z.strictObject({
    kind: z.literal("group"),
    roomId: groupRoomIdSchema,
    to: z.array(z.string().min(1).max(256)).max(64).optional(),
  }),
  z.strictObject({
    kind: z.literal("new"),
    sessionMode: z.enum(["reuse", "per_run"]).optional(),
    harnessId: harnessIdSchema.optional(),
    roleSlug: roleSlugSchema.optional(),
    model: roleModelSchema.optional(),
    thinkingOptionId: harnessThinkingOptionIdSchema.optional(),
    permissionModeId: harnessPermissionModeIdSchema.optional(),
    cwd: z.string().trim().min(1).max(16_384).optional(),
    worktree: z.string().trim().min(1).max(256).optional(),
    titlePrefix: z.string().max(120).optional(),
    showInSidebar: z.boolean().optional(),
  }),
]);

type CliTargetSpec = z.infer<typeof cliTargetSpecSchema>;

const cliCreateBodySchema = z.strictObject({
  name: scheduleNameSchema,
  prompt: schedulePromptSchema,
  trigger: validatedScheduleTriggerSchema.optional(),
  triggerDelayMs: z.number().int().min(MIN_ONCE_DELAY_MS).optional(),
  timezone: z.string().trim().min(1).max(128).optional(),
  target: cliTargetSpecSchema.optional(),
  busyPolicy: scheduleBusyPolicySchema.optional(),
  maxRuns: z.number().int().positive().optional(),
  silentNoReply: z.boolean().optional(),
  replace: z.boolean().optional(),
});

const cliUpdateBodySchema = z.strictObject({
  id: scheduleIdSchema,
  name: scheduleNameSchema.optional(),
  prompt: schedulePromptSchema.optional(),
  trigger: validatedScheduleTriggerSchema.optional(),
  triggerDelayMs: z.number().int().min(MIN_ONCE_DELAY_MS).optional(),
  timezone: z.string().trim().min(1).max(128).optional(),
  busyPolicy: scheduleBusyPolicySchema.optional(),
  maxRuns: z.number().int().positive().nullable().optional(),
  silentNoReply: z.boolean().optional(),
  enabled: z.boolean().optional(),
});

const cliIdBodySchema = z.strictObject({
  id: scheduleIdSchema,
});

function resolveServerTrigger(
  api: ScheduleCliApi,
  input: {
    readonly trigger?: ScheduleTrigger | undefined;
    readonly triggerDelayMs?: number | undefined;
    readonly timezone?: string | undefined;
  },
  existingTrigger?: ScheduleTrigger,
): ScheduleTrigger | undefined {
  if (input.trigger !== undefined && input.triggerDelayMs !== undefined) {
    throw invalid("Specify either trigger or triggerDelayMs, not both");
  }
  if (input.trigger !== undefined) return input.trigger;
  if (input.triggerDelayMs !== undefined) {
    const timezone = input.timezone ?? defaultTimezone();
    if (!isValidIanaTimezone(timezone)) {
      throw invalid(`Invalid IANA timezone: ${timezone}`);
    }
    const nowMs = api.now ? api.now() : Date.now();
    return {
      kind: "once",
      runAt: nowMs + input.triggerDelayMs,
      timezone,
    };
  }
  if (input.timezone !== undefined && existingTrigger !== undefined) {
    if (!isValidIanaTimezone(input.timezone)) {
      throw invalid(`Invalid IANA timezone: ${input.timezone}`);
    }
    return { ...existingTrigger, timezone: input.timezone };
  }
  return undefined;
}

async function resolveTargetForCreate(
  api: ScheduleCliApi,
  spec: CliTargetSpec | undefined,
  agentThreadId: string | undefined,
): Promise<ScheduleTarget> {
  if (spec === undefined) {
    if (!agentThreadId) {
      throw invalid(
        "schedule create requires --target (thread, new, or group) outside a managed Thread session",
      );
    }
    const activeRooms = await api.listActiveGroupRoomsForThread(agentThreadId);
    if (activeRooms.length > 0) {
      throw invalid(
        "This Thread is an active member of Group Room(s); do not implicitly bind a private chat schedule. Specify --target group --room <roomId>, --target new, or --target thread --thread <id>.",
        {
          groupRooms: activeRooms.map((room) => ({ roomId: room.roomId, name: room.name })),
        },
      );
    }
    const meta = await api.getThreadMeta(agentThreadId);
    return {
      kind: "thread",
      threadId: agentThreadId,
      ...(meta?.title ? { threadTitleSnapshot: meta.title } : {}),
      ...(meta?.harnessId && harnessIdSchema.safeParse(meta.harnessId).success
        ? { harnessIdSnapshot: meta.harnessId }
        : {}),
    };
  }

  if (spec.kind === "current") {
    if (!agentThreadId) {
      throw invalid("--target current requires a managed Thread session");
    }
    const meta = await api.getThreadMeta(agentThreadId);
    return {
      kind: "thread",
      threadId: agentThreadId,
      ...(meta?.title ? { threadTitleSnapshot: meta.title } : {}),
      ...(meta?.harnessId && harnessIdSchema.safeParse(meta.harnessId).success
        ? { harnessIdSnapshot: meta.harnessId }
        : {}),
    };
  }

  if (spec.kind === "thread") {
    const meta = await api.getThreadMeta(spec.threadId);
    return {
      kind: "thread",
      threadId: spec.threadId,
      ...(meta?.title ? { threadTitleSnapshot: meta.title } : {}),
      ...(meta?.harnessId && harnessIdSchema.safeParse(meta.harnessId).success
        ? { harnessIdSnapshot: meta.harnessId }
        : {}),
    };
  }

  if (spec.kind === "group") {
    const room = await api.getGroupRoom(spec.roomId);
    if (agentThreadId) {
      const member = room?.members.find(
        (m) => m.hostId === undefined && m.threadId === agentThreadId && m.status === "active",
      );
      if (!room || !member) {
        throw forbidden(
          "Calling Thread must be an active member of the target Group Room to create a group schedule",
        );
      }
    } else if (!room) {
      throw invalid(`Group Room not found: ${spec.roomId}`);
    }
    const mentions = resolveGroupMentions(room, spec.to ?? []);
    return {
      kind: "group",
      roomId: room.roomId,
      ...(room.title ? { roomNameSnapshot: room.title } : {}),
      mentionMode: mentions.mentionMode,
      ...(mentions.targetMemberIds !== undefined
        ? { targetMemberIds: mentions.targetMemberIds }
        : {}),
    };
  }

  // spec.kind === "new"
  if (!spec.harnessId && !spec.roleSlug) {
    throw invalid("--target new requires --harness <id> or --role <slug>");
  }
  let cwd = spec.cwd;
  if (!cwd) {
    if (!agentThreadId) {
      throw invalid("--target new requires --cwd outside a managed Thread session");
    }
    const meta = await api.getThreadMeta(agentThreadId);
    cwd = meta?.cwd?.trim();
    if (!cwd) {
      throw invalid(
        "--target new requires --cwd because the calling Thread has no known workspace",
      );
    }
  }
  return {
    kind: "new_thread",
    sessionMode: spec.sessionMode ?? "reuse",
    ...(spec.harnessId !== undefined ? { harnessId: spec.harnessId } : {}),
    ...(spec.roleSlug !== undefined ? { roleSlug: spec.roleSlug } : {}),
    ...(spec.model !== undefined ? { model: spec.model } : {}),
    ...(spec.thinkingOptionId !== undefined ? { thinkingOptionId: spec.thinkingOptionId } : {}),
    ...(spec.permissionModeId !== undefined ? { permissionModeId: spec.permissionModeId } : {}),
    cwd,
    ...(spec.worktree !== undefined ? { worktree: spec.worktree } : {}),
    ...(spec.titlePrefix !== undefined ? { titlePrefix: spec.titlePrefix } : {}),
    ...(spec.showInSidebar !== undefined ? { showInSidebar: spec.showInSidebar } : {}),
  };
}

/** Route `/v1/schedule/*` HTTP control requests with Agent anti-footgun and safety guardrails. */
export async function routeScheduleCliRequest(
  api: ScheduleCliApi | undefined,
  route: string,
  body: Record<string, unknown>,
  auth?: DelegationCallerAuthContext,
): Promise<unknown> {
  if (!api) {
    throw new DelegationControlError("UNSUPPORTED", "Schedules are unavailable on this Host");
  }
  const { callerThreadId, ...payload } = body;
  const agentThreadId =
    auth?.kind === "agent" ? resolveAgentThreadId(api, auth, callerThreadId) : undefined;

  if (route === SCHEDULE_CLI_LIST) {
    const parsed = schedulesListParamsSchema.safeParse(payload);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid schedule list parameters");
    }
    return api.engine.list(parsed.data);
  }

  if (route === SCHEDULE_CLI_GET) {
    const parsed = cliIdBodySchema.safeParse(payload);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid schedule get parameters");
    }
    return api.engine.get(parsed.data);
  }

  if (route === SCHEDULE_CLI_RUNS) {
    const parsed = schedulesRunsListParamsSchema.safeParse(payload);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid schedule runs parameters");
    }
    return api.engine.listRuns(parsed.data);
  }

  // Write routes: block recursive schedule creation/mutation from schedule-originated turns.
  if (agentThreadId) {
    assertNotScheduledTurn(api, agentThreadId);
  }

  if (route === SCHEDULE_CLI_CREATE) {
    const parsed = cliCreateBodySchema.safeParse(payload);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid schedule create parameters");
    }
    const trigger = resolveServerTrigger(api, {
      trigger: parsed.data.trigger,
      triggerDelayMs: parsed.data.triggerDelayMs,
      timezone: parsed.data.timezone,
    });
    if (!trigger) {
      throw invalid(
        "schedule create requires a trigger (--at, --in, --every, --daily, --weekly, or --cron)",
      );
    }
    const target = await resolveTargetForCreate(api, parsed.data.target, agentThreadId);
    const trimmedName = parsed.data.name.trim();
    const createdBy =
      agentThreadId ??
      (auth?.kind === "external-client" && auth.client !== LOCAL_CLI_CLIENT_NAME
        ? clientOrigin(auth.client)
        : "user");

    const createRecord = () =>
      api.engine.create({
        name: trimmedName,
        prompt: parsed.data.prompt,
        trigger,
        target,
        ...(parsed.data.busyPolicy !== undefined ? { busyPolicy: parsed.data.busyPolicy } : {}),
        ...(parsed.data.silentNoReply !== undefined
          ? { silentNoReply: parsed.data.silentNoReply }
          : {}),
        ...(parsed.data.maxRuns !== undefined ? { maxRuns: parsed.data.maxRuns } : {}),
        createdBy,
      });

    if (parsed.data.replace === true) {
      const targetKey = scheduleTargetKey(target);
      return serializeScheduleReplace(api.engine, `${trimmedName}\0${targetKey}`, async () => {
        const { schedules } = await api.engine.list({});
        const existing = schedules.find(
          (candidate) =>
            candidate.name === trimmedName && scheduleTargetKey(candidate.target) === targetKey,
        );
        if (!existing) {
          return createRecord();
        }
        if (agentThreadId) {
          await assertAgentCanMutateSchedule(api, agentThreadId, existing);
        }
        const mergedTarget: ScheduleTarget =
          target.kind === "new_thread" &&
          existing.target.kind === "new_thread" &&
          target.sessionMode === "reuse" &&
          existing.target.boundThreadId !== undefined &&
          sameNewThreadCreationConfig(existing.target, target)
            ? { ...target, boundThreadId: existing.target.boundThreadId }
            : target;
        return api.engine.update({
          id: existing.id,
          name: trimmedName,
          prompt: parsed.data.prompt,
          trigger,
          target: mergedTarget,
          enabled: true,
          ...(parsed.data.busyPolicy !== undefined ? { busyPolicy: parsed.data.busyPolicy } : {}),
          ...(parsed.data.silentNoReply !== undefined
            ? { silentNoReply: parsed.data.silentNoReply }
            : {}),
          maxRuns: parsed.data.maxRuns ?? null,
        });
      });
    }

    return createRecord();
  }

  if (route === SCHEDULE_CLI_UPDATE) {
    const parsed = cliUpdateBodySchema.safeParse(payload);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid schedule update parameters");
    }
    const { schedule: existing } = await api.engine.get({ id: parsed.data.id });
    if (!existing) {
      throw new DelegationControlError("THREAD_NOT_FOUND", `Schedule not found: ${parsed.data.id}`);
    }
    if (agentThreadId) {
      await assertAgentCanMutateSchedule(api, agentThreadId, existing);
    }
    const trigger = resolveServerTrigger(
      api,
      {
        trigger: parsed.data.trigger,
        triggerDelayMs: parsed.data.triggerDelayMs,
        timezone: parsed.data.timezone,
      },
      existing.trigger,
    );
    const updateParams: SchedulesUpdateParams = {
      id: parsed.data.id,
      ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
      ...(parsed.data.prompt !== undefined ? { prompt: parsed.data.prompt } : {}),
      ...(trigger !== undefined ? { trigger } : {}),
      ...(parsed.data.busyPolicy !== undefined ? { busyPolicy: parsed.data.busyPolicy } : {}),
      ...(parsed.data.maxRuns !== undefined ? { maxRuns: parsed.data.maxRuns } : {}),
      ...(parsed.data.silentNoReply !== undefined
        ? { silentNoReply: parsed.data.silentNoReply }
        : {}),
      ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
    };
    return api.engine.update(updateParams);
  }

  if (
    route === SCHEDULE_CLI_PAUSE ||
    route === SCHEDULE_CLI_RESUME ||
    route === SCHEDULE_CLI_DELETE ||
    route === SCHEDULE_CLI_RUN ||
    route === SCHEDULE_CLI_RESET_BINDING
  ) {
    const parsed = cliIdBodySchema.safeParse(payload);
    if (!parsed.success) {
      throw invalid(parsed.error.issues[0]?.message ?? "Invalid schedule ID");
    }
    const { schedule: existing } = await api.engine.get({ id: parsed.data.id });
    if (existing && agentThreadId) {
      await assertAgentCanMutateSchedule(api, agentThreadId, existing);
    }
    if (route === SCHEDULE_CLI_PAUSE) return api.engine.pause(parsed.data);
    if (route === SCHEDULE_CLI_RESUME) return api.engine.resume(parsed.data);
    if (route === SCHEDULE_CLI_DELETE) return api.engine.delete(parsed.data);
    if (route === SCHEDULE_CLI_RUN) return api.engine.runNow(parsed.data);
    return api.engine.resetBinding(parsed.data);
  }

  throw invalid("Unknown schedule route");
}

function formatTrigger(trigger: ScheduleTrigger): string {
  switch (trigger.kind) {
    case "once":
      return `once(${new Date(trigger.runAt).toISOString()}, ${trigger.timezone})`;
    case "every":
      return `every(${trigger.intervalMinutes}m, ${trigger.timezone})`;
    case "daily":
      return `daily(${String(trigger.hour).padStart(2, "0")}:${String(trigger.minute).padStart(2, "0")}, ${trigger.timezone})`;
    case "weekly":
      return `weekly(${trigger.weekdays.join(",")}@${String(trigger.hour).padStart(2, "0")}:${String(trigger.minute).padStart(2, "0")}, ${trigger.timezone})`;
    case "cron":
      return `cron("${trigger.expression}", ${trigger.timezone})`;
  }
}

function formatTarget(target: ScheduleTarget): string {
  if (target.kind === "thread") return `thread:${target.threadId}`;
  if (target.kind === "group") {
    return `group:${target.roomId}(${target.mentionMode})`;
  }
  const bound = target.boundThreadId ? ` bound=${target.boundThreadId}` : "";
  return `new_thread:${target.sessionMode}(${target.harnessId ?? target.roleSlug ?? "default"} cwd=${target.cwd}${bound})`;
}

function formatScheduleLine(schedule: ScheduleRecord): string {
  const next = schedule.nextRunAt !== null ? new Date(schedule.nextRunAt).toISOString() : "none";
  return `${schedule.id} [${schedule.status}] ${schedule.name} | ${formatTrigger(schedule.trigger)} | ${formatTarget(schedule.target)} | next=${next}`;
}

function formatScheduleDetail(schedule: ScheduleRecord): string {
  const lines = [
    `id: ${schedule.id}`,
    `name: ${schedule.name}`,
    `status: ${schedule.status} (enabled=${schedule.enabled})`,
    `trigger: ${formatTrigger(schedule.trigger)}`,
    `target: ${formatTarget(schedule.target)}`,
    `busyPolicy: ${schedule.busyPolicy}`,
    `silentNoReply: ${schedule.silentNoReply}`,
    `runs: ${schedule.completedRuns}${schedule.maxRuns !== undefined ? `/${schedule.maxRuns}` : ""}`,
    `nextRunAt: ${schedule.nextRunAt !== null ? new Date(schedule.nextRunAt).toISOString() : "none"}`,
    `createdBy: ${schedule.createdBy}`,
  ];
  if (schedule.autoPauseReason) lines.push(`autoPauseReason: ${schedule.autoPauseReason}`);
  lines.push("---", schedule.prompt);
  return lines.join("\n");
}

function formatRunLine(run: ScheduleRunRecord): string {
  const started = new Date(run.startedAt).toISOString();
  const detail = run.error ? ` error=${run.error}` : run.summary ? ` summary=${run.summary}` : "";
  return `#${run.runNumber} [${run.status}] (${run.triggerKind}) runId=${run.runId} started=${started}${detail}`;
}

function parseCreateTargetOptions(
  options: ReadonlyMap<string, string>,
  repeated: ReadonlyMap<string, string[]>,
): CliTargetSpec | undefined {
  const rawTarget = options.get("--target");
  const rawThread = options.get("--thread");
  const rawRoom = options.get("--room");
  const rawTo = repeated.get("--to") ?? [];
  const rawSessionMode = options.get("--session-mode");
  const rawHarness = options.get("--harness");
  const rawRole = options.get("--role");
  const rawModel = options.get("--model");
  const rawThinking = options.get("--thinking");
  const rawPermissionMode = options.get("--permission-mode");
  const rawCwd = options.get("--cwd");
  const rawWorktree = options.get("--worktree");
  const rawTitlePrefix = options.get("--title-prefix");
  const showInSidebar = parseOptionalBoolean(options, "--show-in-sidebar");

  const hasNewOptions =
    rawSessionMode !== undefined ||
    rawHarness !== undefined ||
    rawRole !== undefined ||
    rawModel !== undefined ||
    rawThinking !== undefined ||
    rawPermissionMode !== undefined ||
    rawCwd !== undefined ||
    rawWorktree !== undefined ||
    rawTitlePrefix !== undefined ||
    showInSidebar !== undefined;

  if (rawTarget === undefined) {
    if (rawThread !== undefined || rawRoom !== undefined || rawTo.length > 0 || hasNewOptions) {
      throw invalid(
        "Target-specific options require an explicit --target (current|thread|new|group)",
      );
    }
    return undefined;
  }

  if (
    rawTarget !== "current" &&
    rawTarget !== "thread" &&
    rawTarget !== "new" &&
    rawTarget !== "group"
  ) {
    throw invalid("--target must be current, thread, new, or group");
  }

  if (rawTarget !== "thread" && rawThread !== undefined) {
    throw invalid("--thread is only valid with --target thread");
  }
  if (rawTarget !== "group" && (rawRoom !== undefined || rawTo.length > 0)) {
    throw invalid("--room and --to are only valid with --target group");
  }
  if (rawTarget !== "new" && hasNewOptions) {
    throw invalid(
      "New-session options (--harness/--role/--cwd/--session-mode/...) require --target new",
    );
  }

  if (rawTarget === "current") {
    return { kind: "current" };
  }
  if (rawTarget === "thread") {
    if (!rawThread) throw invalid("--target thread requires --thread <id>");
    return { kind: "thread", threadId: normalizeScheduleThreadId(rawThread) };
  }
  if (rawTarget === "group") {
    const roomId = groupRoomIdSchema.safeParse(rawRoom);
    if (!roomId.success) throw invalid("--target group requires --room <roomId> (UUID)");
    return {
      kind: "group",
      roomId: roomId.data,
      ...(rawTo.length > 0 ? { to: rawTo } : {}),
    };
  }

  // rawTarget === "new"
  let sessionMode: "reuse" | "per_run" = "reuse";
  if (rawSessionMode !== undefined) {
    if (rawSessionMode === "reuse") {
      sessionMode = "reuse";
    } else if (rawSessionMode === "per-run" || rawSessionMode === "per_run") {
      sessionMode = "per_run";
    } else {
      throw invalid("--session-mode must be reuse or per-run");
    }
  }
  const roleSlug = parseDelegationRoleSlug(rawRole);
  let harnessId: HarnessId | undefined;
  if (rawHarness !== undefined) {
    const parsedHarness = harnessIdSchema.safeParse(rawHarness);
    if (!parsedHarness.success) throw invalid("--harness must be a valid Harness ID");
    harnessId = parsedHarness.data;
  }
  if (!harnessId && !roleSlug) {
    throw invalid("--target new requires --harness <id> or --role <slug>");
  }
  let model: string | undefined;
  if (rawModel !== undefined) {
    const parsed = roleModelSchema.safeParse(rawModel);
    if (!parsed.success) throw invalid("--model is invalid");
    model = parsed.data;
  }
  let thinkingOptionId: z.infer<typeof harnessThinkingOptionIdSchema> | undefined;
  if (rawThinking !== undefined) {
    const parsed = harnessThinkingOptionIdSchema.safeParse(rawThinking);
    if (!parsed.success) throw invalid("--thinking is invalid");
    thinkingOptionId = parsed.data;
  }
  let permissionModeId: z.infer<typeof harnessPermissionModeIdSchema> | undefined;
  if (rawPermissionMode !== undefined) {
    const parsed = harnessPermissionModeIdSchema.safeParse(rawPermissionMode);
    if (!parsed.success) throw invalid("--permission-mode is invalid");
    permissionModeId = parsed.data;
  }
  const cwd = rawCwd !== undefined ? path.resolve(process.cwd(), rawCwd) : undefined;
  return {
    kind: "new",
    sessionMode,
    ...(harnessId !== undefined ? { harnessId } : {}),
    ...(roleSlug !== undefined ? { roleSlug } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(thinkingOptionId !== undefined ? { thinkingOptionId } : {}),
    ...(permissionModeId !== undefined ? { permissionModeId } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
    ...(rawWorktree !== undefined ? { worktree: rawWorktree } : {}),
    ...(rawTitlePrefix !== undefined ? { titlePrefix: rawTitlePrefix } : {}),
    ...(showInSidebar !== undefined ? { showInSidebar } : {}),
  };
}

/** Execute `codexhost schedule <subcommand> ...`. */
export async function runScheduleCli(input: {
  command: string | undefined;
  arguments: string[];
  stdin: (Readable & { isTTY?: boolean }) | undefined;
  callerThreadId: string | undefined;
  request(route: string, body: Record<string, unknown>): Promise<unknown>;
}): Promise<string> {
  const caller = input.callerThreadId ? { callerThreadId: input.callerThreadId } : {};

  if (input.command === "list") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    if (positionals.length > 0) throw invalid("schedule list accepts no positional arguments");
    const format = parseFormat(options);
    assertAllowedOptions(options, new Set(["--target-thread", "--room", "--status"]));
    const rawThread = options.get("--target-thread");
    const rawRoom = options.get("--room");
    const rawStatus = options.get("--status");
    const targetThreadId =
      rawThread !== undefined ? normalizeScheduleThreadId(rawThread) : undefined;
    let roomId: string | undefined;
    if (rawRoom !== undefined) {
      const parsed = groupRoomIdSchema.safeParse(rawRoom);
      if (!parsed.success) throw invalid("--room must be a Group Room UUID");
      roomId = parsed.data;
    }
    let status: z.infer<typeof scheduleStatusSchema> | undefined;
    if (rawStatus !== undefined) {
      const parsed = scheduleStatusSchema.safeParse(rawStatus);
      if (!parsed.success) {
        throw invalid("--status must be active, paused, completed, or auto_paused");
      }
      status = parsed.data;
    }
    const result = schedulesListResultSchema.parse(
      await input.request(SCHEDULE_CLI_LIST, {
        ...(targetThreadId !== undefined ? { targetThreadId } : {}),
        ...(roomId !== undefined ? { roomId } : {}),
        ...(status !== undefined ? { status } : {}),
        ...caller,
      }),
    );
    return renderOutput(format, result, result.schedules.map(formatScheduleLine).join("\n"));
  }

  if (input.command === "get") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    const id = scheduleIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !id.success) throw invalid("Provide one Schedule UUID");
    const format = parseFormat(options);
    assertAllowedOptions(options, new Set());
    const result = schedulesGetResultSchema.parse(
      await input.request(SCHEDULE_CLI_GET, { id: id.data, ...caller }),
    );
    return renderOutput(
      format,
      result,
      result.schedule ? formatScheduleDetail(result.schedule) : `Schedule ${id.data} not found`,
    );
  }

  if (input.command === "runs") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    const id = scheduleIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !id.success) throw invalid("Provide one Schedule UUID");
    const format = parseFormat(options);
    assertAllowedOptions(options, new Set(["--limit"]));
    const rawLimit = options.get("--limit");
    const limit = rawLimit !== undefined ? parsePositiveInt(rawLimit, "--limit", 500) : undefined;
    const result = schedulesRunsListResultSchema.parse(
      await input.request(SCHEDULE_CLI_RUNS, {
        scheduleId: id.data,
        ...(limit !== undefined ? { limit } : {}),
        ...caller,
      }),
    );
    return renderOutput(format, result, result.runs.map(formatRunLine).join("\n"));
  }

  if (input.command === "create") {
    const { positionals, options, repeated } = parseDelegationArguments(input.arguments, ["--to"]);
    if (positionals.length > 0) throw invalid("schedule create accepts no positional arguments");
    const format = parseFormat(options);
    assertAllowedOptions(
      options,
      new Set([
        "--name",
        "--prompt",
        "--prompt-file",
        "--at",
        "--in",
        "--every",
        "--daily",
        "--weekly",
        "--cron",
        "--tz",
        "--target",
        "--thread",
        "--room",
        "--to",
        "--session-mode",
        "--harness",
        "--role",
        "--model",
        "--thinking",
        "--permission-mode",
        "--cwd",
        "--worktree",
        "--title-prefix",
        "--show-in-sidebar",
        "--busy",
        "--max-runs",
        "--silent-no-reply",
        "--replace",
      ]),
    );
    const rawName = options.get("--name");
    const nameParsed = scheduleNameSchema.safeParse(rawName);
    if (!nameParsed.success) {
      throw invalid(nameParsed.error.issues[0]?.message ?? "schedule create requires --name");
    }
    const prompt = await resolveCliTextInput(options, "--prompt", input.stdin);
    if (!prompt?.trim()) {
      throw invalid("schedule create requires --prompt or --prompt-file");
    }
    if (scheduleUtf8ByteLength(prompt) > SCHEDULE_MAX_PROMPT_BYTES) {
      throw invalid(`Schedule prompt must be at most ${SCHEDULE_MAX_PROMPT_BYTES} UTF-8 bytes`);
    }
    const triggerParsed = parseTriggerOptions(options);
    if (!triggerParsed.trigger && triggerParsed.triggerDelayMs === undefined) {
      throw invalid(
        "schedule create requires one trigger option (--at, --in, --every, --daily, --weekly, or --cron)",
      );
    }
    const target = parseCreateTargetOptions(options, repeated);
    const rawBusy = options.get("--busy");
    let busyPolicy: z.infer<typeof scheduleBusyPolicySchema> | undefined;
    if (rawBusy !== undefined) {
      const parsed = scheduleBusyPolicySchema.safeParse(rawBusy);
      if (!parsed.success) throw invalid("--busy must be queue or skip");
      busyPolicy = parsed.data;
    }
    const rawMaxRuns = options.get("--max-runs");
    const maxRuns =
      rawMaxRuns !== undefined ? parsePositiveInt(rawMaxRuns, "--max-runs") : undefined;
    const silentNoReply = parseOptionalBoolean(options, "--silent-no-reply");
    const replace = parseOptionalBoolean(options, "--replace");

    const result = schedulesCreateResultSchema.parse(
      await input.request(SCHEDULE_CLI_CREATE, {
        name: nameParsed.data,
        prompt,
        ...(triggerParsed.trigger !== undefined ? { trigger: triggerParsed.trigger } : {}),
        ...(triggerParsed.triggerDelayMs !== undefined
          ? {
              triggerDelayMs: triggerParsed.triggerDelayMs,
              timezone: triggerParsed.timezone,
            }
          : {}),
        ...(target !== undefined ? { target } : {}),
        ...(busyPolicy !== undefined ? { busyPolicy } : {}),
        ...(maxRuns !== undefined ? { maxRuns } : {}),
        ...(silentNoReply !== undefined ? { silentNoReply } : {}),
        ...(replace !== undefined ? { replace } : {}),
        ...caller,
      }),
    );
    return renderOutput(format, result, formatScheduleDetail(result.schedule));
  }

  if (input.command === "update") {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    const id = scheduleIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !id.success) throw invalid("Provide one Schedule UUID");
    const format = parseFormat(options);
    assertAllowedOptions(
      options,
      new Set([
        "--name",
        "--prompt",
        "--prompt-file",
        "--at",
        "--in",
        "--every",
        "--daily",
        "--weekly",
        "--cron",
        "--tz",
        "--busy",
        "--max-runs",
        "--silent-no-reply",
        "--enabled",
      ]),
    );
    const rawName = options.get("--name");
    let name: string | undefined;
    if (rawName !== undefined) {
      const parsed = scheduleNameSchema.safeParse(rawName);
      if (!parsed.success) throw invalid(parsed.error.issues[0]?.message ?? "Invalid --name");
      name = parsed.data;
    }
    const prompt = await resolveCliTextInput(options, "--prompt", input.stdin);
    if (prompt !== undefined) {
      if (!prompt.trim()) throw invalid("--prompt must not be empty");
      if (scheduleUtf8ByteLength(prompt) > SCHEDULE_MAX_PROMPT_BYTES) {
        throw invalid(`Schedule prompt must be at most ${SCHEDULE_MAX_PROMPT_BYTES} UTF-8 bytes`);
      }
    }
    const triggerParsed = parseTriggerOptions(options);
    const rawBusy = options.get("--busy");
    let busyPolicy: z.infer<typeof scheduleBusyPolicySchema> | undefined;
    if (rawBusy !== undefined) {
      const parsed = scheduleBusyPolicySchema.safeParse(rawBusy);
      if (!parsed.success) throw invalid("--busy must be queue or skip");
      busyPolicy = parsed.data;
    }
    const rawMaxRuns = options.get("--max-runs");
    let maxRuns: number | null | undefined;
    if (rawMaxRuns !== undefined) {
      maxRuns =
        rawMaxRuns === "none" || rawMaxRuns === "clear"
          ? null
          : parsePositiveInt(rawMaxRuns, "--max-runs");
    }
    const silentNoReply = parseOptionalBoolean(options, "--silent-no-reply");
    const enabled = parseOptionalBoolean(options, "--enabled");
    if (
      name === undefined &&
      prompt === undefined &&
      triggerParsed.trigger === undefined &&
      triggerParsed.triggerDelayMs === undefined &&
      triggerParsed.timezone === undefined &&
      busyPolicy === undefined &&
      maxRuns === undefined &&
      silentNoReply === undefined &&
      enabled === undefined
    ) {
      throw invalid("schedule update requires at least one field to change");
    }
    const result = schedulesUpdateResultSchema.parse(
      await input.request(SCHEDULE_CLI_UPDATE, {
        id: id.data,
        ...(name !== undefined ? { name } : {}),
        ...(prompt !== undefined ? { prompt } : {}),
        ...(triggerParsed.trigger !== undefined ? { trigger: triggerParsed.trigger } : {}),
        ...(triggerParsed.triggerDelayMs !== undefined
          ? { triggerDelayMs: triggerParsed.triggerDelayMs, timezone: triggerParsed.timezone }
          : triggerParsed.timezone !== undefined
            ? { timezone: triggerParsed.timezone }
            : {}),
        ...(busyPolicy !== undefined ? { busyPolicy } : {}),
        ...(maxRuns !== undefined ? { maxRuns } : {}),
        ...(silentNoReply !== undefined ? { silentNoReply } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
        ...caller,
      }),
    );
    return renderOutput(format, result, formatScheduleDetail(result.schedule));
  }

  if (
    input.command === "pause" ||
    input.command === "resume" ||
    input.command === "delete" ||
    input.command === "run" ||
    input.command === "reset-binding"
  ) {
    const { positionals, options } = parseDelegationArguments(input.arguments);
    const id = scheduleIdSchema.safeParse(positionals[0]);
    if (positionals.length !== 1 || !id.success) throw invalid("Provide one Schedule UUID");
    const format = parseFormat(options);
    assertAllowedOptions(options, new Set());
    if (input.command === "pause") {
      const result = schedulesPauseResultSchema.parse(
        await input.request(SCHEDULE_CLI_PAUSE, { id: id.data, ...caller }),
      );
      return renderOutput(format, result, formatScheduleLine(result.schedule));
    }
    if (input.command === "resume") {
      const result = schedulesResumeResultSchema.parse(
        await input.request(SCHEDULE_CLI_RESUME, { id: id.data, ...caller }),
      );
      return renderOutput(format, result, formatScheduleLine(result.schedule));
    }
    if (input.command === "delete") {
      const result = schedulesDeleteResultSchema.parse(
        await input.request(SCHEDULE_CLI_DELETE, { id: id.data, ...caller }),
      );
      return renderOutput(
        format,
        result,
        result.deleted ? `Deleted schedule ${id.data}` : `Schedule ${id.data} not found`,
      );
    }
    if (input.command === "run") {
      const result = schedulesRunNowResultSchema.parse(
        await input.request(SCHEDULE_CLI_RUN, { id: id.data, ...caller }),
      );
      return renderOutput(
        format,
        result,
        `Triggered run #${result.runNumber} (${result.runId}) status=${result.status}`,
      );
    }
    const result = schedulesResetBindingResultSchema.parse(
      await input.request(SCHEDULE_CLI_RESET_BINDING, { id: id.data, ...caller }),
    );
    return renderOutput(format, result, formatScheduleLine(result.schedule));
  }

  throw invalid(
    "Use schedule list, get, runs, create, update, pause, resume, delete, run or reset-binding; see schedule --help",
  );
}
