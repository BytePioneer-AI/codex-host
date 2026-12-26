/**
 * Pure schedule-resolution helpers for single-chat and group-chat header quick-entry buttons.
 * Header buttons are shown only when the active conversation is linked to at least one existing schedule.
 */
import type { ScheduleRecord } from "@codexhost/shared-contracts/schedules";
import type { SchedulesLoadStatus } from "./store.ts";

const EMPTY_SCHEDULES: readonly ScheduleRecord[] = [];

export interface ResolveSessionHeaderSchedulesInput {
  readonly sessionId: string;
  readonly sessionBlank: boolean;
  readonly status: SchedulesLoadStatus;
  readonly scheduleRefId?: string | undefined;
  readonly byId: ReadonlyMap<string, ScheduleRecord>;
  readonly byThreadId: ReadonlyMap<string, readonly ScheduleRecord[]>;
}

export function resolveSessionHeaderSchedules({
  sessionId,
  sessionBlank,
  status,
  scheduleRefId,
  byId,
  byThreadId,
}: ResolveSessionHeaderSchedulesInput): readonly ScheduleRecord[] {
  if (sessionBlank || sessionId.startsWith("draft-") || status === "unsupported") {
    return EMPTY_SCHEDULES;
  }
  const direct = byThreadId.get(sessionId);
  const refSchedule = scheduleRefId ? byId.get(scheduleRefId) : undefined;
  if (refSchedule === undefined) {
    return direct ?? EMPTY_SCHEDULES;
  }
  if (direct === undefined || direct.length === 0) {
    return [refSchedule];
  }
  if (direct.some((item) => item.id === refSchedule.id)) {
    return direct;
  }
  return [...direct, refSchedule];
}

export interface ResolveGroupHeaderSchedulesInput {
  readonly roomId: string;
  readonly hasBinding: boolean;
  readonly status: SchedulesLoadStatus | undefined;
  readonly byRoomId: ReadonlyMap<string, readonly ScheduleRecord[]> | undefined;
}

export function resolveGroupHeaderSchedules({
  roomId,
  hasBinding,
  status,
  byRoomId,
}: ResolveGroupHeaderSchedulesInput): readonly ScheduleRecord[] {
  if (!hasBinding || status === "unsupported") {
    return EMPTY_SCHEDULES;
  }
  return byRoomId?.get(roomId) ?? EMPTY_SCHEDULES;
}
