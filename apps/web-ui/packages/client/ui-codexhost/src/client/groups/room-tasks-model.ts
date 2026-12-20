/** View-model helpers for collapsible room Tasks. Host records remain authoritative. */
import {
  roomTaskDraftSchema,
  roomTasksParamsSchema,
  type GroupMember,
  type GroupMessage,
  type RoomTask,
  type RoomTaskDraft,
  type RoomTasksResult,
} from "@codexhost/shared-contracts";
import { matchesSenderFilter } from "./sender-filter.ts";

export const ROOM_TASK_STATUS_KEYS = [
  "waiting",
  "ready",
  "running",
  "needsInput",
  "review",
  "done",
  "stopped",
  "failed",
  "unknown",
] as const;

export type RoomTaskStatus = RoomTask["status"];

export type RoomTasksAvailability = "loading" | "ready" | "unavailable" | "error";

export interface RoomTasksMemberRef {
  readonly memberId: string;
  readonly displayName: string;
  readonly threadId: string;
  readonly status: GroupMember["status"];
}

export interface RoomTaskActionState {
  readonly canStart: boolean;
  readonly canRefresh: boolean;
  readonly canStop: boolean;
  readonly canAccept: boolean;
  readonly canEdit: boolean;
  readonly ownerMissing: boolean;
}

export interface RoomTaskView {
  readonly task: RoomTask;
  readonly status: RoomTaskStatus;
  readonly statusKey: `tasks.status.${RoomTaskStatus}`;
  readonly ownerId: string;
  readonly ownerName: string | null;
  readonly ownerThreadId: string;
  readonly ownerMissing: boolean;
  /** The recorded owner Thread still belongs to a seat in the room, even when that seat is muted. */
  readonly canOpenOwnerThread: boolean;
  readonly sourceSeq: number;
  readonly reason: string | undefined;
  readonly evidence: string | undefined;
  readonly latestAttemptId: string | undefined;
  readonly actions: RoomTaskActionState;
}

export interface RoomTasksView {
  readonly roomId: string;
  readonly revision: number;
  readonly readOnly: boolean;
  readonly leaderId: string | undefined;
  readonly leaderName: string | null;
  readonly tasks: readonly RoomTaskView[];
}

export type RoomTaskDraftError =
  "owner" | "duplicateOwner" | "cycle" | "missingDependency" | "selfDependency" | "invalid";

const OCCUPYING_STATUSES: ReadonlySet<RoomTaskStatus> = new Set([
  "waiting",
  "ready",
  "running",
  "needsInput",
  "review",
  "failed",
  "unknown",
]);

const EDITABLE_STATUSES: ReadonlySet<RoomTaskStatus> = new Set([
  "waiting",
  "ready",
  "failed",
  "stopped",
]);

export function isPublicRoomMessage(
  message: Pick<GroupMessage, "senderType" | "visibleToMemberIds">,
): boolean {
  if (message.senderType === "system") return false;
  return message.visibleToMemberIds === undefined;
}

export function isRoomTasksSupportedRoomId(roomId: string): boolean {
  return roomTasksParamsSchema.safeParse({ roomId, action: "list" }).success;
}

export function classifyRoomTasksFailure(error: unknown): "unsupported" | "failed" {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  // A coded reply is decided by its code alone: "Task not found" (-32602) is a failed request,
  // not a Host without room Tasks.
  if (typeof code === "number") return code === -32601 || code === 404 ? "unsupported" : "failed";
  const message = error instanceof Error ? error.message : String(error);
  if (/method not found|method unavailable|unknown method|HTTP 404/iu.test(message)) {
    return "unsupported";
  }
  return "failed";
}

/** Where a task's source message is, so "not shown" is not reported as "not loaded". */
export function roomTaskSourceRevealTarget(
  message: GroupMessage | undefined,
  selectedSenderIds: ReadonlySet<string>,
): "unloaded" | "filtered" | "loaded" {
  if (message === undefined) return "unloaded";
  return matchesSenderFilter(message, selectedSenderIds) ? "loaded" : "filtered";
}

export interface RoomTasksMutationGate {
  /** Claim the single mutation slot; null while another mutation of this room session runs. */
  begin(): number | null;
  isCurrent(token: number): boolean;
  /** Release the slot; false when the token belongs to an earlier room session. */
  end(token: number): boolean;
  /** Start a new room session; every earlier token becomes stale. */
  reset(): void;
}

export function createRoomTasksMutationGate(): RoomTasksMutationGate {
  let issued = 0;
  let active: number | null = null;
  return {
    begin: () => (active === null ? (active = ++issued) : null),
    isCurrent: (token) => active === token,
    end: (token) => {
      if (active !== token) return false;
      active = null;
      return true;
    },
    reset: () => {
      active = null;
    },
  };
}

export function parseRoomTaskPaths(text: string): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const raw of text.split(/\r?\n/u)) {
    const value = raw.trim();
    if (value.length === 0 || seen.has(value)) continue;
    seen.add(value);
    paths.push(value);
  }
  return paths;
}

export function occupyingOwnerIds(
  tasks: readonly RoomTask[],
  exceptTaskId?: string,
): ReadonlySet<string> {
  const owners = new Set<string>();
  for (const task of tasks) {
    if (exceptTaskId !== undefined && task.id === exceptTaskId) continue;
    if (OCCUPYING_STATUSES.has(task.status)) owners.add(task.ownerId);
  }
  return owners;
}

export function dependencyWouldCycle(
  tasks: readonly Pick<RoomTask, "id" | "dependsOn">[],
  taskId: string,
  dependsOn: readonly string[],
): boolean {
  const graph = new Map<string, readonly string[]>();
  for (const task of tasks) {
    graph.set(task.id, task.id === taskId ? dependsOn : task.dependsOn);
  }
  if (!graph.has(taskId)) graph.set(taskId, dependsOn);
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const walk = (id: string): boolean => {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    for (const next of graph.get(id) ?? []) {
      if (walk(next)) return true;
    }
    visiting.delete(id);
    visited.add(id);
    return false;
  };
  return walk(taskId);
}

export function validateRoomTaskDraft(input: {
  readonly draft: RoomTaskDraft;
  readonly tasks: readonly RoomTask[];
  readonly members: readonly RoomTasksMemberRef[];
  readonly editingTaskId?: string | undefined;
}): RoomTaskDraftError | null {
  const parsed = roomTaskDraftSchema.safeParse(input.draft);
  if (!parsed.success) return "invalid";
  const owner = input.members.find((member) => member.memberId === parsed.data.ownerId);
  if (owner === undefined || owner.status === "removed") return "owner";
  if (occupyingOwnerIds(input.tasks, input.editingTaskId).has(parsed.data.ownerId)) {
    return "duplicateOwner";
  }
  const known = new Set(input.tasks.map((task) => task.id));
  for (const dep of parsed.data.dependsOn) {
    if (input.editingTaskId !== undefined && dep === input.editingTaskId) return "selfDependency";
    if (!known.has(dep)) return "missingDependency";
  }
  const cycleId = input.editingTaskId ?? "__new__";
  const cycleTasks =
    input.editingTaskId === undefined
      ? [...input.tasks, { id: cycleId, dependsOn: parsed.data.dependsOn }]
      : input.tasks;
  if (dependencyWouldCycle(cycleTasks, cycleId, parsed.data.dependsOn)) return "cycle";
  return null;
}

export function roomTaskActions(
  task: RoomTask,
  options: {
    readonly readOnly: boolean;
    readonly unavailable: boolean;
    readonly busy: boolean;
    readonly startBlocked?: boolean;
    readonly ownerMissing: boolean;
  },
): RoomTaskActionState {
  const blocked = options.readOnly || options.unavailable || options.busy;
  const attempt = latestAttempt(task);
  const uncertainStop =
    task.status === "stopped" &&
    attempt !== undefined &&
    !["completed", "interrupted", "failed"].includes(attempt.status);
  return {
    canStart:
      !blocked &&
      !options.startBlocked &&
      !options.ownerMissing &&
      (task.status === "ready" ||
        (task.status === "failed" && ["failed", "interrupted"].includes(attempt?.status ?? "")) ||
        (task.status === "stopped" && !uncertainStop && attempt?.status !== "completed")),
    canRefresh:
      !blocked && (uncertainStop || ["running", "needsInput", "unknown"].includes(task.status)),
    // Stopping only ends tracking, so it is offered for an unknown dispatch too. The attempt stays
    // unresolved, which keeps Start and Edit closed until a Refresh settles it.
    canStop: !blocked && !["done", "stopped"].includes(task.status),
    canAccept:
      !blocked &&
      (task.status === "review" ||
        (!options.ownerMissing &&
          (task.status === "unknown" || task.status === "stopped") &&
          attempt?.status === "unknown" &&
          !attempt.turnId &&
          attempt.step !== undefined &&
          attempt.hostId === "local" &&
          attempt.ownerId === task.ownerId &&
          attempt.threadId === task.ownerThreadId)),
    canEdit: !blocked && !uncertainStop && EDITABLE_STATUSES.has(task.status),
    ownerMissing: options.ownerMissing,
  };
}

function memberById(
  members: readonly RoomTasksMemberRef[],
  memberId: string,
): RoomTasksMemberRef | undefined {
  return members.find((member) => member.memberId === memberId);
}

export function latestAttempt(task: RoomTask): RoomTask["attempts"][number] | undefined {
  return task.attempts.length === 0 ? undefined : task.attempts[task.attempts.length - 1];
}

export function deriveRoomTasksView(
  result: RoomTasksResult,
  room: {
    readonly leaderMemberId?: string | null | undefined;
    readonly members: readonly RoomTasksMemberRef[];
  },
  options: {
    readonly unavailable?: boolean | undefined;
    readonly busyTaskId?: string | null | undefined;
  } = {},
): RoomTasksView {
  const leaderId = room.leaderMemberId ?? undefined;
  const leader = leaderId === undefined ? undefined : memberById(room.members, leaderId);
  return {
    roomId: result.roomId,
    revision: result.revision,
    readOnly: result.readOnly,
    leaderId,
    leaderName: leader?.status === "removed" ? null : (leader?.displayName ?? null),
    tasks: result.tasks.map((task) => {
      const owner = memberById(room.members, task.ownerId);
      const ownerMissing = owner?.status !== "active" || owner.threadId !== task.ownerThreadId;
      const attempt = latestAttempt(task);
      return {
        task,
        status: task.status,
        statusKey: `tasks.status.${task.status}`,
        ownerId: task.ownerId,
        ownerName: ownerMissing ? null : (owner?.displayName ?? null),
        ownerThreadId: task.ownerThreadId,
        ownerMissing,
        canOpenOwnerThread:
          owner !== undefined &&
          owner.status !== "removed" &&
          owner.threadId === task.ownerThreadId,
        sourceSeq: task.sourceSeq,
        reason: task.reason ?? attempt?.reason,
        evidence: task.evidence ?? attempt?.evidence,
        latestAttemptId: attempt?.requestId,
        actions: roomTaskActions(task, {
          readOnly: result.readOnly,
          unavailable: options.unavailable === true,
          busy: options.busyTaskId === task.id,
          ownerMissing,
          startBlocked:
            task.dependsOn.some(
              (id) => !result.tasks.some((other) => other.id === id && other.status === "done"),
            ) ||
            (task.status === "stopped" &&
              occupyingOwnerIds(result.tasks, task.id).has(task.ownerId)),
        }),
      };
    }),
  };
}

export function emptyRoomTasksResult(roomId: string): RoomTasksResult {
  return { roomId, revision: 0, readOnly: false, tasks: [] };
}

export function canCreateRoomTask(options: {
  readonly availability: RoomTasksAvailability;
  readonly readOnly: boolean;
  readonly message: Pick<GroupMessage, "senderType" | "visibleToMemberIds">;
}): boolean {
  return (
    options.availability === "ready" && !options.readOnly && isPublicRoomMessage(options.message)
  );
}

export function draftErrorLocaleKey(
  error: RoomTaskDraftError,
): `tasks.error.${RoomTaskDraftError}` {
  return `tasks.error.${error}`;
}
