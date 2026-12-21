import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  GROUP_SCHEDULE_MAX_LOGS_PER_ROOM,
  GROUP_SCHEDULE_MAX_PER_MEMBER,
  computeNextGroupScheduleRunAt,
  groupMemberScheduleSchema,
  groupScheduleRunLogSchema,
  type GroupMember,
  type GroupMemberSchedule,
  type GroupRoom,
  type GroupScheduleRunLog,
  type GroupScheduleTrigger,
  type GroupsSchedulesCreateParams,
  type GroupsSchedulesCreateResult,
  type GroupsSchedulesDeleteParams,
  type GroupsSchedulesDeleteResult,
  type GroupsSchedulesListParams,
  type GroupsSchedulesListResult,
  type GroupsSchedulesLogsParams,
  type GroupsSchedulesLogsResult,
  type GroupsSchedulesRunParams,
  type GroupsSchedulesRunResult,
  type GroupsSchedulesUpdateParams,
  type GroupsSchedulesUpdateResult,
} from "@codexhost/shared-contracts";
import { z } from "zod";
import { DelegationControlError } from "./delegation-types.js";

const DEFAULT_TICK_INTERVAL_MS = 15_000;
const STORE_SCHEMA_VERSION = 1;

const persistedStoreEnvelopeSchema = z.object({
  version: z.literal(STORE_SCHEMA_VERSION),
  schedules: z.array(z.unknown()).default([]),
  logs: z.array(z.unknown()).default([]),
});

export interface GroupScheduleDispatcher {
  readonly dataDir?: string | undefined;
  readonly tickIntervalMs?: number | undefined;
  readonly now?: (() => number) | undefined;
  getRoom(roomId: string): Promise<GroupRoom | null>;
  isMemberBusy(room: GroupRoom, member: GroupMember): boolean;
  dispatchScheduleWake(
    room: GroupRoom,
    member: GroupMember,
    schedule: GroupMemberSchedule,
    trigger: GroupScheduleTrigger,
  ): Promise<{ messageSeq?: number | undefined }>;
  onChanged(roomId: string): void;
  diagnose?(error: unknown): void;
}

/**
 * Per-member periodic scheduler for Group Chat rooms with atomic JSON persistence,
 * busy-member skip protection, re-entrancy guards, and bounded per-room run logs.
 */
export class GroupScheduleManager {
  readonly #schedules = new Map<string, GroupMemberSchedule>();
  readonly #logs: GroupScheduleRunLog[] = [];
  readonly #running = new Set<string>();
  readonly #roomCleanupEpoch = new Map<string, number>();
  readonly #storePath?: string | undefined;
  readonly #tickIntervalMs: number;
  readonly #now: () => number;
  #timer: ReturnType<typeof setInterval> | null = null;
  #closed = false;
  #loaded = false;
  #loadFailed = false;
  #loadError?: string | undefined;
  #corruptBackupPending = false;

  constructor(private readonly dispatcher: GroupScheduleDispatcher) {
    this.#storePath = dispatcher.dataDir
      ? path.join(dispatcher.dataDir, "group-schedules.json")
      : undefined;
    this.#tickIntervalMs = Math.max(250, dispatcher.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS);
    this.#now = dispatcher.now ?? Date.now;
  }

  start(): void {
    this.#ensureLoaded();
    if (this.#closed || this.#timer !== null) return;
    this.#timer = setInterval(() => {
      void this.tick().catch((error) => this.dispatcher.diagnose?.(error));
    }, this.#tickIntervalMs);
    this.#timer.unref?.();
  }

  close(): void {
    this.#closed = true;
    if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
    }
  }

  #ensureLoaded(): void {
    if (this.#loaded) return;
    if (!this.#storePath || !existsSync(this.#storePath)) {
      this.#loaded = true;
      this.#loadFailed = false;
      this.#loadError = undefined;
      return;
    }
    try {
      const raw = readFileSync(this.#storePath, "utf8");
      const envelope = persistedStoreEnvelopeSchema.safeParse(JSON.parse(raw));
      if (!envelope.success) {
        const reason = envelope.error.issues[0]?.message ?? "Invalid schedule store envelope";
        this.#loadFailed = true;
        this.#loadError = reason;
        this.dispatcher.diagnose?.(new Error(`Failed to parse group schedules store: ${reason}`));
        return;
      }
      const now = this.#now();
      let droppedInvalid = 0;
      for (const rawItem of envelope.data.schedules) {
        const parsed = groupMemberScheduleSchema.safeParse(rawItem);
        if (!parsed.success) {
          droppedInvalid += 1;
          this.dispatcher.diagnose?.(
            new Error(
              `Skipping invalid group schedule entry: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`,
            ),
          );
          continue;
        }
        const item = parsed.data;
        // On restart, schedule the next future run rather than backfilling missed offline ticks.
        const nextRunAt = item.enabled
          ? item.nextRunAt && item.nextRunAt > now
            ? item.nextRunAt
            : computeNextGroupScheduleRunAt(item, now)
          : undefined;
        this.#schedules.set(item.scheduleId, {
          ...item,
          ...(nextRunAt !== undefined ? { nextRunAt } : { nextRunAt: undefined }),
        });
      }
      for (const rawLog of envelope.data.logs) {
        const parsed = groupScheduleRunLogSchema.safeParse(rawLog);
        if (!parsed.success) {
          droppedInvalid += 1;
          this.dispatcher.diagnose?.(
            new Error(
              `Skipping invalid group schedule log entry: ${parsed.error.issues[0]?.message ?? "schema mismatch"}`,
            ),
          );
          continue;
        }
        this.#logs.push(parsed.data);
      }
      if (droppedInvalid > 0) {
        this.#corruptBackupPending = true;
      }
      this.#loaded = true;
      this.#loadFailed = false;
      this.#loadError = undefined;
    } catch (error) {
      this.#loadFailed = true;
      this.#loadError = error instanceof Error ? error.message : String(error);
      this.dispatcher.diagnose?.(error);
    }
  }

  #persist(options?: { readonly throwOnError?: boolean }): void {
    if (!this.#storePath) return;
    if (this.#loadFailed) {
      const error = new DelegationControlError(
        "INTERNAL_ERROR",
        `Refusing to overwrite group schedules store after load failure: ${this.#loadError ?? "unreadable store"}`,
      );
      if (options?.throwOnError) throw error;
      this.dispatcher.diagnose?.(error);
      return;
    }
    let tmp: string | undefined;
    try {
      const dir = path.dirname(this.#storePath);
      mkdirSync(dir, { recursive: true });
      if (this.#corruptBackupPending && existsSync(this.#storePath)) {
        try {
          copyFileSync(this.#storePath, `${this.#storePath}.corrupt.${this.#now()}`);
        } catch (backupError) {
          this.dispatcher.diagnose?.(backupError);
        }
        this.#corruptBackupPending = false;
      }
      const payload = JSON.stringify(
        {
          version: STORE_SCHEMA_VERSION,
          schedules: [...this.#schedules.values()],
          logs: this.#logs,
        },
        null,
        2,
      );
      tmp = `${this.#storePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
      writeFileSync(tmp, payload, { encoding: "utf8", mode: 0o600 });
      renameSync(tmp, this.#storePath);
      tmp = undefined;
    } catch (error) {
      if (tmp !== undefined) {
        try {
          rmSync(tmp, { force: true });
        } catch {
          // Best-effort cleanup of temporary persistence file.
        }
      }
      this.dispatcher.diagnose?.(error);
      if (options?.throwOnError) {
        throw new DelegationControlError(
          "INTERNAL_ERROR",
          `Failed to persist group schedules: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  #appendLog(entry: GroupScheduleRunLog): void {
    this.#logs.push(entry);
    // Keep logs bounded per room (newest preserved).
    const roomLogs = this.#logs.filter((item) => item.roomId === entry.roomId);
    if (roomLogs.length > GROUP_SCHEDULE_MAX_LOGS_PER_ROOM) {
      const excess = roomLogs.length - GROUP_SCHEDULE_MAX_LOGS_PER_ROOM;
      const dropIds = new Set(roomLogs.slice(0, excess).map((item) => item.runId));
      for (let i = this.#logs.length - 1; i >= 0; i--) {
        if (dropIds.has(this.#logs[i]!.runId)) {
          this.#logs.splice(i, 1);
        }
      }
    }
  }

  async list(input: GroupsSchedulesListParams): Promise<GroupsSchedulesListResult> {
    this.#ensureLoaded();
    const schedules = [...this.#schedules.values()]
      .filter(
        (item) =>
          item.roomId === input.roomId &&
          (input.memberId === undefined || item.memberId === input.memberId),
      )
      .sort((a, b) => a.createdAt - b.createdAt);
    return { schedules };
  }

  async create(input: GroupsSchedulesCreateParams): Promise<GroupsSchedulesCreateResult> {
    this.#ensureLoaded();
    const room = await this.dispatcher.getRoom(input.roomId);
    if (!room) {
      throw new DelegationControlError("THREAD_NOT_FOUND", "Group room not found");
    }
    const member = room.members.find(
      (m) => m.memberId === input.memberId && m.status !== "removed",
    );
    if (!member) {
      throw new DelegationControlError("THREAD_NOT_FOUND", "Group member not found");
    }
    const memberSchedules = [...this.#schedules.values()].filter(
      (item) => item.roomId === input.roomId && item.memberId === input.memberId,
    );
    if (memberSchedules.length >= GROUP_SCHEDULE_MAX_PER_MEMBER) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        `A member can have at most ${GROUP_SCHEDULE_MAX_PER_MEMBER} scheduled tasks`,
      );
    }
    const now = this.#now();
    const enabled = input.enabled ?? true;
    const base = {
      scheduleId: randomUUID(),
      roomId: input.roomId,
      memberId: input.memberId,
      name: input.name.trim(),
      prompt: input.prompt.trim(),
      kind: input.kind,
      ...(input.kind === "interval" ? { intervalMinutes: input.intervalMinutes } : {}),
      ...(input.kind === "cron" ? { cronExpr: input.cronExpr?.trim() } : {}),
      enabled,
      skipIfBusy: input.skipIfBusy ?? true,
      visibility: input.visibility ?? "public",
      runCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    const nextRunAt = computeNextGroupScheduleRunAt(base, now);
    const schedule = groupMemberScheduleSchema.parse({
      ...base,
      ...(nextRunAt !== undefined ? { nextRunAt } : {}),
    });
    this.#schedules.set(schedule.scheduleId, schedule);
    try {
      this.#persist({ throwOnError: true });
    } catch (error) {
      this.#schedules.delete(schedule.scheduleId);
      throw error;
    }
    this.dispatcher.onChanged(input.roomId);
    return { schedule };
  }

  async update(input: GroupsSchedulesUpdateParams): Promise<GroupsSchedulesUpdateResult> {
    this.#ensureLoaded();
    const existing = this.#schedules.get(input.scheduleId);
    if (!existing || existing.roomId !== input.roomId) {
      throw new DelegationControlError("THREAD_NOT_FOUND", "Group schedule not found");
    }
    const now = this.#now();
    const nextKind = input.kind ?? existing.kind;
    const nextEnabled = input.enabled ?? existing.enabled;
    const nextInterval =
      nextKind === "interval" ? (input.intervalMinutes ?? existing.intervalMinutes) : undefined;
    const nextCron =
      nextKind === "cron" ? (input.cronExpr?.trim() ?? existing.cronExpr) : undefined;

    const timingChanged =
      input.kind !== undefined ||
      input.intervalMinutes !== undefined ||
      input.cronExpr !== undefined ||
      (input.enabled === true && !existing.enabled);

    const draft = {
      ...existing,
      ...(input.name !== undefined ? { name: input.name.trim() } : {}),
      ...(input.prompt !== undefined ? { prompt: input.prompt.trim() } : {}),
      kind: nextKind,
      intervalMinutes: nextInterval,
      cronExpr: nextCron,
      enabled: nextEnabled,
      ...(input.skipIfBusy !== undefined ? { skipIfBusy: input.skipIfBusy } : {}),
      ...(input.visibility !== undefined ? { visibility: input.visibility } : {}),
      updatedAt: now,
    };

    const nextRunAt = nextEnabled
      ? timingChanged || existing.nextRunAt === undefined
        ? computeNextGroupScheduleRunAt(draft, now)
        : existing.nextRunAt
      : undefined;

    const parsed = groupMemberScheduleSchema.safeParse({
      ...draft,
      nextRunAt,
    });
    if (!parsed.success) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        parsed.error.issues[0]?.message ?? "Invalid schedule update",
      );
    }
    this.#schedules.set(parsed.data.scheduleId, parsed.data);
    try {
      this.#persist({ throwOnError: true });
    } catch (error) {
      this.#schedules.set(existing.scheduleId, existing);
      throw error;
    }
    this.dispatcher.onChanged(input.roomId);
    return { schedule: parsed.data };
  }

  async delete(input: GroupsSchedulesDeleteParams): Promise<GroupsSchedulesDeleteResult> {
    this.#ensureLoaded();
    const existing = this.#schedules.get(input.scheduleId);
    if (!existing || existing.roomId !== input.roomId) {
      return { deleted: false };
    }
    this.#schedules.delete(input.scheduleId);
    try {
      this.#persist({ throwOnError: true });
    } catch (error) {
      this.#schedules.set(existing.scheduleId, existing);
      throw error;
    }
    this.dispatcher.onChanged(input.roomId);
    return { deleted: true };
  }

  async run(input: GroupsSchedulesRunParams): Promise<GroupsSchedulesRunResult> {
    this.#ensureLoaded();
    const existing = this.#schedules.get(input.scheduleId);
    if (!existing || existing.roomId !== input.roomId) {
      throw new DelegationControlError("THREAD_NOT_FOUND", "Group schedule not found");
    }
    const result = await this.#executeSchedule(existing.scheduleId, "manual");
    if (!result) {
      throw new DelegationControlError("THREAD_NOT_FOUND", "Group schedule no longer exists");
    }
    return result;
  }

  async logs(input: GroupsSchedulesLogsParams): Promise<GroupsSchedulesLogsResult> {
    this.#ensureLoaded();
    const limit = input.limit ?? 50;
    const matched = this.#logs
      .filter(
        (entry) =>
          entry.roomId === input.roomId &&
          (input.scheduleId === undefined || entry.scheduleId === input.scheduleId) &&
          (input.memberId === undefined || entry.memberId === input.memberId),
      )
      .slice(-limit)
      .reverse();
    return { logs: matched };
  }

  cleanupRoom(roomId: string): void {
    this.#roomCleanupEpoch.set(roomId, (this.#roomCleanupEpoch.get(roomId) ?? 0) + 1);
    this.#ensureLoaded();
    let changed = false;
    for (const [id, item] of this.#schedules) {
      if (item.roomId === roomId) {
        this.#schedules.delete(id);
        changed = true;
      }
    }
    for (let i = this.#logs.length - 1; i >= 0; i--) {
      if (this.#logs[i]!.roomId === roomId) {
        this.#logs.splice(i, 1);
        changed = true;
      }
    }
    if (changed) this.#persist();
  }

  cleanupMember(roomId: string, memberId: string): void {
    this.#ensureLoaded();
    let changed = false;
    for (const [id, item] of this.#schedules) {
      if (item.roomId === roomId && item.memberId === memberId) {
        this.#schedules.delete(id);
        changed = true;
      }
    }
    if (changed) {
      this.#persist();
      this.dispatcher.onChanged(roomId);
    }
  }

  async tick(): Promise<void> {
    if (this.#closed) return;
    this.#ensureLoaded();
    const now = this.#now();
    const dueIds = [...this.#schedules.values()]
      .filter(
        (item) =>
          item.enabled &&
          item.nextRunAt !== undefined &&
          item.nextRunAt <= now &&
          !this.#running.has(item.scheduleId),
      )
      .map((item) => item.scheduleId);
    for (const scheduleId of dueIds) {
      if (this.#closed) break;
      await this.#executeSchedule(scheduleId, "timer").catch((error) => {
        this.dispatcher.diagnose?.(error);
      });
    }
  }

  async #executeSchedule(
    scheduleId: string,
    trigger: GroupScheduleTrigger,
  ): Promise<GroupsSchedulesRunResult | undefined> {
    if (this.#running.has(scheduleId)) {
      if (trigger === "timer") return undefined;
      throw new DelegationControlError("THREAD_BUSY", "This scheduled task is already running");
    }
    const current = this.#schedules.get(scheduleId);
    if (!current) {
      if (trigger === "timer") return undefined;
      throw new DelegationControlError("THREAD_NOT_FOUND", "Group schedule not found");
    }
    const startedAt = this.#now();
    if (
      trigger === "timer" &&
      (!current.enabled || current.nextRunAt === undefined || current.nextRunAt > startedAt)
    ) {
      return undefined;
    }

    this.#running.add(scheduleId);
    const cleanupEpoch = this.#roomCleanupEpoch.get(current.roomId) ?? 0;
    try {
      const room = await this.dispatcher.getRoom(current.roomId);
      if (!room) {
        this.cleanupRoom(current.roomId);
        if (trigger === "timer") return undefined;
        throw new DelegationControlError("THREAD_NOT_FOUND", "Group room no longer exists");
      }
      const refreshed = this.#schedules.get(scheduleId);
      if (trigger === "timer") {
        if (
          !refreshed ||
          !refreshed.enabled ||
          refreshed.nextRunAt === undefined ||
          refreshed.nextRunAt > this.#now()
        ) {
          return undefined;
        }
      }
      const activeSchedule = refreshed ?? current;
      const member = room.members.find(
        (m) => m.memberId === activeSchedule.memberId && m.status !== "removed",
      );
      if (!member) {
        this.cleanupMember(activeSchedule.roomId, activeSchedule.memberId);
        if (trigger === "timer") return undefined;
        throw new DelegationControlError("THREAD_NOT_FOUND", "Group member no longer exists");
      }

      let status: GroupScheduleRunLog["status"] = "ok";
      let messageSeq: number | undefined;
      let errorText: string | undefined;

      if (member.status !== "active") {
        status = "error";
        errorText = `Member @${member.handle} is ${member.status}`;
      } else if (
        trigger === "timer" &&
        activeSchedule.skipIfBusy &&
        this.dispatcher.isMemberBusy(room, member)
      ) {
        status = "skipped_busy";
        errorText = `Skipped because @${member.handle} is currently busy`;
      } else {
        try {
          const dispatched = await this.dispatcher.dispatchScheduleWake(
            room,
            member,
            activeSchedule,
            trigger,
          );
          messageSeq = dispatched.messageSeq;
        } catch (error) {
          status = "error";
          errorText = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
          if (
            typeof error === "object" &&
            error !== null &&
            "messageSeq" in error &&
            typeof error.messageSeq === "number"
          ) {
            messageSeq = error.messageSeq;
          }
        }
      }

      const finishedAt = this.#now();
      const roomCleanedUp =
        (this.#roomCleanupEpoch.get(activeSchedule.roomId) ?? 0) !== cleanupEpoch;
      const latest = this.#schedules.get(activeSchedule.scheduleId) ?? activeSchedule;
      const nextRunAt = latest.enabled
        ? computeNextGroupScheduleRunAt(latest, finishedAt)
        : undefined;
      const updated: GroupMemberSchedule = {
        ...latest,
        lastRunAt: startedAt,
        lastRunStatus: status,
        ...(errorText !== undefined ? { lastRunError: errorText } : { lastRunError: undefined }),
        ...(nextRunAt !== undefined ? { nextRunAt } : { nextRunAt: undefined }),
        runCount: status === "ok" ? latest.runCount + 1 : latest.runCount,
        updatedAt: finishedAt,
      };
      const log: GroupScheduleRunLog = {
        runId: randomUUID(),
        scheduleId: activeSchedule.scheduleId,
        roomId: activeSchedule.roomId,
        memberId: activeSchedule.memberId,
        scheduleName: activeSchedule.name,
        trigger,
        startedAt,
        finishedAt,
        status,
        ...(messageSeq !== undefined ? { messageSeq } : {}),
        ...(errorText !== undefined ? { error: errorText } : {}),
      };
      if (roomCleanedUp) {
        return { schedule: updated, log };
      }
      if (this.#schedules.has(activeSchedule.scheduleId)) {
        this.#schedules.set(activeSchedule.scheduleId, updated);
      }
      this.#appendLog(log);
      this.#persist();
      this.dispatcher.onChanged(activeSchedule.roomId);
      return { schedule: updated, log };
    } finally {
      this.#running.delete(scheduleId);
    }
  }
}
