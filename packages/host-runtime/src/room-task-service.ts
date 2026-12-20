import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  roomTasksParamsSchema,
  type GroupMember,
  type GroupRoom,
  type RoomTask,
  type RoomTaskAttempt,
  type RoomTaskDraft,
  type RoomTasksParams,
  type RoomTasksResult,
} from "@codexhost/shared-contracts";

import {
  DelegationControlError,
  type DelegationControlApi,
  type DelegationControlErrorCode,
} from "./delegation-types.js";
import {
  LOCAL_HOST_ID,
  REASONS,
  applyObservation,
  isConfirmedFailure,
  isLive,
  isTurnlessRefusal,
  isUnresolved,
  notStarted,
  reconcile,
  recoverOrphanedDispatches,
  sendFailure,
  type Observation,
} from "./room-task-recovery.js";
import { RoomTaskStore, type RoomTaskState } from "./room-task-store.js";

/** Operator rollback: `1`/`true` serves the stored task list read-only and refuses every change. */
export const ROOM_TASKS_READ_ONLY_ENV = "CODEXHOST_ROOM_TASKS_READ_ONLY";
const MAX_TASKS_PER_ROOM = 64;
const MAX_ARCHIVED_TASKS_PER_ROOM = 256;
/** Each attempt is one explicit user start; the cap bounds the stored inspection history. */
const MAX_ATTEMPTS_PER_TASK = 16;
const MAX_CWD_LENGTH = 4096;

type TaskStatus = RoomTask["status"];

/** Statuses a user may edit; any live or finished attempt freezes the task's definition. */
const EDITABLE: ReadonlySet<TaskStatus> = new Set(["waiting", "ready", "failed", "stopped"]);
/** Statuses from which an explicit start is allowed once every prerequisite is done. */
const STARTABLE: ReadonlySet<TaskStatus> = new Set(["ready", "failed", "stopped"]);
/** Actions that can add, move, revive or retire a path claim. `list` and `refresh` cannot. */
const CLAIM_ACTIONS: ReadonlySet<RoomTasksParams["action"]> = new Set([
  "create",
  "edit",
  "start",
  "stop",
  "accept",
]);
/** Statuses that are still tracking a dispatched Turn. */
const TRACKING: ReadonlySet<TaskStatus> = new Set(["running", "needsInput", "unknown"]);
/** A seat may own one task that is not in one of these statuses. */
const FINISHED: ReadonlySet<TaskStatus> = new Set(["done", "stopped"]);

export interface RoomTaskServiceArgs {
  directory: string;
  room: (roomId: string) => Promise<GroupRoom | null>;
  whileRostersFrozen: <T>(work: () => Promise<T>) => Promise<T>;
  /** True only when `seq` is a public (non-private) message of the room. */
  publicSource: (roomId: string, seq: number) => Promise<boolean>;
  api: Pick<DelegationControlApi, "send" | "read">;
}

function fail(code: DelegationControlErrorCode, message: string): never {
  throw new DelegationControlError(code, message);
}

function readOnlyRollback(): boolean {
  const value = process.env[ROOM_TASKS_READ_ONLY_ENV]?.trim().toLowerCase();
  return value === "1" || value === "true";
}

/**
 * Room tasks record who is responsible for what. The task owner is an explicit room seat
 * (`ownerId` + the exact `ownerThreadId` captured when assigned); it is never the room leader and
 * never inferred from a handle. Work starts only on an explicit `start`, as one message to the
 * owner's existing local Thread. Each attempt freezes the step it sent and its dispatch receipt
 * (Host, Thread, Turn, folder); nothing is replayed, resent or retried automatically, and group
 * wake queues are not involved.
 */
export class RoomTaskService {
  readonly #store: RoomTaskStore;
  readonly #room: RoomTaskServiceArgs["room"];
  readonly #whileRostersFrozen: RoomTaskServiceArgs["whileRostersFrozen"];
  readonly #publicSource: RoomTaskServiceArgs["publicSource"];
  readonly #api: RoomTaskServiceArgs["api"];

  constructor(args: RoomTaskServiceArgs) {
    this.#store = new RoomTaskStore(args.directory);
    this.#room = args.room;
    this.#whileRostersFrozen = args.whileRostersFrozen;
    this.#publicSource = args.publicSource;
    this.#api = args.api;
  }

  async execute(input: RoomTasksParams): Promise<RoomTasksResult> {
    const params = roomTasksParamsSchema.parse(input);
    // Changes to who claims which paths also wait for any cross-room claim check (code feedback).
    // Lock order is always claims, then room.
    return CLAIM_ACTIONS.has(params.action)
      ? this.#store.withClaims(() => this.#execute(params))
      : this.#execute(params);
  }

  /** Runs `work` while no task in any room can be created, reassigned, stopped or accepted. */
  withClaimsLocked<T>(work: () => Promise<T>): Promise<T> {
    return this.#store.withClaims(work);
  }

  #execute(params: RoomTasksParams): Promise<RoomTasksResult> {
    return this.#store.withRoom(params.roomId, async () => {
      const room = await this.#room(params.roomId);
      if (!room) fail("INVALID_ARGUMENT", "Room not found");
      if (room.remote) fail("UNSUPPORTED", "Room tasks are only available in local rooms");
      const state = await this.#store.load(params.roomId);
      const readOnly = state.newerFormat || readOnlyRollback() || (await this.#store.readOnly());
      const recovered = recoverOrphanedDispatches(state.tasks);
      if (params.action === "list") {
        return result(recovered ? { ...state, tasks: recovered } : state, readOnly);
      }
      if (readOnly) fail("FORBIDDEN", "Room tasks are read-only");
      if (recovered) {
        // Same revision: `list` already serves this view; it is not a user change.
        await this.#store.save({ ...state, tasks: recovered });
        state.tasks = recovered;
      }
      switch (params.action) {
        case "create":
          return this.#create(room, state, params);
        case "edit":
          return this.#edit(room, state, params);
        case "start":
          return this.#start(room, state, params);
        case "refresh":
          return this.#refresh(state, params);
        case "stop":
          return this.#stop(state, params);
        case "accept":
          return this.#accept(state, params);
      }
    });
  }

  async #create(
    room: GroupRoom,
    state: RoomTaskState,
    params: Extract<RoomTasksParams, { action: "create" }>,
  ): Promise<RoomTasksResult> {
    requireRevision(state, params.revision);
    if (
      params.sourceSeq > room.lastSeq ||
      !(await this.#publicSource(room.roomId, params.sourceSeq))
    ) {
      fail("INVALID_ARGUMENT", "A task must come from a public room message");
    }
    const id = randomUUID();
    const ownerThreadId = ownerSeat(room, params.draft.ownerId).threadId;
    assertOneUnfinished(state.tasks, params.draft.ownerId, id);
    validateDependencies(state.tasks, id, params.draft);
    const task: RoomTask = {
      ...params.draft,
      id,
      sourceSeq: params.sourceSeq,
      ownerThreadId,
      status: "waiting",
      attempts: [],
    };
    if (state.tasks.length >= MAX_TASKS_PER_ROOM) {
      if (
        state.tasks.length > MAX_TASKS_PER_ROOM ||
        state.archivedTasks.length >= MAX_ARCHIVED_TASKS_PER_ROOM
      ) {
        fail("CONFLICT", "Room task storage is full");
      }
      const candidate = archiveCandidate(state, task);
      if (!candidate) fail("CONFLICT", "No finished room task can be archived safely");
      state.archivedTasks.push(candidate);
      state.tasks = state.tasks.filter((item) => item !== candidate);
    }
    return this.#commit(state, [...state.tasks, task]);
  }

  async #edit(
    room: GroupRoom,
    state: RoomTaskState,
    params: Extract<RoomTasksParams, { action: "edit" }>,
  ): Promise<RoomTasksResult> {
    requireRevision(state, params.revision);
    const current = findTask(state, params.taskId);
    if (!EDITABLE.has(current.status)) {
      fail("CONFLICT", `A ${current.status} task cannot be edited`);
    }
    // A stopped task may still hold an unresolved Turn; reassigning it would make that runnable.
    const last = current.attempts.at(-1);
    if (last && isUnresolved(last)) {
      fail("CONFLICT", "Refresh the last attempt until its outcome is known before editing");
    }
    // Re-reading the seat is the deliberate reassignment path after a seat is removed or replaced.
    const ownerThreadId = ownerSeat(room, params.draft.ownerId).threadId;
    if (!FINISHED.has(current.status))
      assertOneUnfinished(state.tasks, params.draft.ownerId, current.id);
    validateDependencies(state.tasks, current.id, params.draft);
    const { reason: _reason, ...kept } = current;
    const edited: RoomTask = { ...kept, ...params.draft, ownerThreadId };
    return this.#commit(state, replaceTask(state.tasks, edited));
  }

  async #start(
    room: GroupRoom,
    state: RoomTaskState,
    params: Extract<RoomTasksParams, { action: "start" }>,
  ): Promise<RoomTasksResult> {
    // A repeated request (lost response, duplicate click or notification) never dispatches again.
    if (
      [...state.tasks, ...state.archivedTasks].some((task) =>
        task.attempts.some((a) => a.requestId === params.requestId),
      )
    ) {
      return result(state, false);
    }
    // The revision pins the step the user confirmed; a request from before an edit or
    // reassignment is refused rather than sent to the new definition or owner.
    requireRevision(state, params.revision);
    const task = findTask(state, params.taskId);
    if (!STARTABLE.has(task.status)) fail("CONFLICT", `A ${task.status} task cannot be started`);
    if (task.attempts.length >= MAX_ATTEMPTS_PER_TASK)
      fail("CONFLICT", "Too many attempts for this task");
    if (!dependenciesDone(state.tasks, task)) fail("CONFLICT", "Prerequisites are not done");
    assertOneUnfinished(state.tasks, task.ownerId, task.id);
    assertOwnerThread(room, task);
    const threadId = task.ownerThreadId;

    const previous = task.attempts.at(-1);
    let previousRequestId: string | undefined;
    if (previous) {
      if (isUnresolved(previous)) {
        fail("CONFLICT", "Refresh the last attempt until its outcome is known before retrying");
      }
      // After a reassignment the next start is a fresh attempt: the old Thread is not consulted
      // and the attempt is not linked as a retry.
      if (previous.ownerId === task.ownerId && previous.threadId === threadId) {
        if (!isTurnlessRefusal(previous)) {
          // Only a failure confirmed again on its exact Turn may be retried; completed or
          // unconfirmed work is never dispatched again.
          const observed = await this.#observe(previous);
          if (!isConfirmedFailure(observed.attempt)) {
            const updated = applyObservation(task, observed);
            if (!isDeepStrictEqual(updated, task))
              await this.#commit(state, replaceTask(state.tasks, updated));
            fail(
              "CONFLICT",
              "Only a confirmed failure can be retried; refresh and review the last attempt",
            );
          }
        }
        previousRequestId = previous.requestId;
      }
    }

    // A stopped task's Turn on the same Thread blocks only while it is still observed running.
    let tasks = state.tasks;
    let busy = false;
    let observedOthers = false;
    for (const other of tasks) {
      const last = other.attempts.at(-1);
      if (
        other.id === task.id ||
        !last ||
        last.threadId !== threadId ||
        last.hostId !== LOCAL_HOST_ID
      ) {
        continue;
      }
      if (!isLive(last) && !(last.status === "unknown" && last.turnId)) continue;
      const observed = await this.#observe(last);
      const updated = applyObservation(other, observed);
      if (!isDeepStrictEqual(updated, other)) {
        tasks = replaceTask(tasks, updated);
        observedOthers = true;
      }
      if (isLive(observed.attempt)) busy = true;
    }
    if (observedOthers) await this.#commit(state, tasks);
    if (busy) fail("THREAD_BUSY", "The owner already has a task Turn in progress");

    const snapshot = await this.#api.read({ threadId, view: "result" });
    if (snapshot.threadId !== threadId || (snapshot.hostId ?? LOCAL_HOST_ID) !== LOCAL_HOST_ID) {
      fail("CONFLICT", "The owner Thread could not be confirmed on this Host");
    }
    if (snapshot.status === "running" || snapshot.status === "creating") {
      fail("THREAD_BUSY", "The owner Thread is busy");
    }
    // A retry links only to work in the same folder; after a folder handoff it starts fresh.
    const cwd = snapshot.cwd;
    if (previous?.cwd !== undefined && previous.cwd !== cwd) {
      previousRequestId = undefined;
    }

    // Persist the frozen step before dispatch so a crash leaves a visible `sending` record (later
    // recovered as unknown), never a silent or repeated start.
    const step = draftOf(task);
    const attempt: RoomTaskAttempt = {
      requestId: params.requestId,
      ...(previousRequestId === undefined ? {} : { previousRequestId }),
      revision: params.revision,
      ...(cwd && cwd.length <= MAX_CWD_LENGTH ? { cwd } : {}),
      step,
      ownerId: task.ownerId,
      threadId,
      hostId: LOCAL_HOST_ID,
      status: "sending",
      startedAt: Date.now(),
    };
    const current = findTask(state, task.id);
    const { reason: _reason, ...rest } = current;
    await this.#commit(
      state,
      replaceTask(state.tasks, {
        ...rest,
        status: "running",
        attempts: [...current.attempts, attempt],
      }),
    );

    let outcome: Observation;
    let ownerConfirmed = false;
    try {
      // Recheck after persisting the attempt and keep the seat bound until dispatch settles.
      const sent = await this.#whileRostersFrozen(async () => {
        const latest = await this.#room(state.roomId);
        if (!latest || latest.roomId !== state.roomId || latest.remote) {
          fail("CONFLICT", "The local room could not be confirmed");
        }
        assertOwnerThread(latest, task);
        ownerConfirmed = true;
        return this.#api.send({
          threadId,
          message: dispatchMessage(latest, task.id, task.sourceSeq, step),
        });
      });
      outcome =
        sent.threadId === threadId &&
        sent.turnId &&
        (sent.hostId ?? LOCAL_HOST_ID) === LOCAL_HOST_ID
          ? { attempt: { ...attempt, status: "running", turnId: sent.turnId }, status: "running" }
          : {
              attempt: { ...attempt, status: "unknown", reason: REASONS.unconfirmed },
              status: "unknown",
              reason: REASONS.unconfirmed,
            };
    } catch (error) {
      outcome = ownerConfirmed
        ? sendFailure(attempt, error)
        : notStarted(attempt, REASONS.ownerUnconfirmed);
    }
    return this.#commit(
      state,
      replaceTask(state.tasks, applyObservation(findTask(state, task.id), outcome)),
    );
  }

  async #refresh(
    state: RoomTaskState,
    params: Extract<RoomTasksParams, { action: "refresh" }>,
  ): Promise<RoomTasksResult> {
    // Refresh reconciles observed state only, so it does not require the caller's revision. It
    // also serves stopped tasks so a finished Turn stops blocking its owner Thread.
    const task = findTask(state, params.taskId);
    const attempt = task.attempts.at(-1);
    if (!attempt || task.status === "done" || isTurnlessRefusal(attempt)) {
      fail("CONFLICT", `A ${task.status} task has no Turn to refresh`);
    }
    if (!TRACKING.has(task.status) && !isUnresolved(attempt) && task.status !== "failed") {
      fail("CONFLICT", `A ${task.status} task has no Turn to refresh`);
    }
    // After a reassignment the previous owner's settled Turn is history, not something to track.
    if (attempt.ownerId !== task.ownerId || attempt.threadId !== task.ownerThreadId) {
      fail(
        "CONFLICT",
        "The last attempt belongs to a previous owner; start the task to dispatch it",
      );
    }
    const observed = await this.#observe(attempt);
    const next = applyObservation(task, observed);
    // Duplicate refreshes and notifications leave the revision alone when nothing changed.
    if (isDeepStrictEqual(next, task)) return result(state, false);
    return this.#commit(state, replaceTask(state.tasks, next));
  }

  /** Read the attempt's exact Thread with its Turn watched; never another Turn's state. */
  async #observe(attempt: RoomTaskAttempt): Promise<Observation> {
    if (!attempt.turnId) return reconcile(attempt, { error: undefined });
    try {
      const snapshot = await this.#api.read({
        threadId: attempt.threadId,
        view: "result",
        watchTurnIds: [attempt.turnId],
      });
      return reconcile(attempt, { snapshot });
    } catch (error) {
      return reconcile(attempt, { error });
    }
  }

  async #stop(
    state: RoomTaskState,
    params: Extract<RoomTasksParams, { action: "stop" }>,
  ): Promise<RoomTasksResult> {
    requireRevision(state, params.revision);
    const task = findTask(state, params.taskId);
    if (task.status === "done" || task.status === "stopped") {
      fail("CONFLICT", `A ${task.status} task cannot be stopped`);
    }
    // Stop only ends tracking: no Turn is cancelled and the attempt keeps its last observed status,
    // so an unresolved attempt still needs Refresh before any retry.
    const last = task.attempts.at(-1);
    const reason = last && isUnresolved(last) ? REASONS.stoppedTracking : REASONS.stopped;
    return this.#commit(state, replaceTask(state.tasks, { ...task, status: "stopped", reason }));
  }

  async #accept(
    state: RoomTaskState,
    params: Extract<RoomTasksParams, { action: "accept" }>,
  ): Promise<RoomTasksResult> {
    requireRevision(state, params.revision);
    const task = findTask(state, params.taskId);
    const last = task.attempts.at(-1);
    if (params.verifiedRequestId !== undefined) {
      if (
        (task.status !== "unknown" && task.status !== "stopped") ||
        last?.status !== "unknown" ||
        last.turnId ||
        last.requestId !== params.verifiedRequestId ||
        last.hostId !== LOCAL_HOST_ID ||
        last.ownerId !== task.ownerId ||
        last.threadId !== task.ownerThreadId ||
        !isDeepStrictEqual(last.step, draftOf(task))
      ) {
        fail("CONFLICT", "Only the original task with a missing Turn receipt can be verified");
      }
      return this.#whileRostersFrozen(async () => {
        const room = await this.#room(state.roomId);
        if (!room || room.roomId !== state.roomId || room.remote)
          fail("CONFLICT", "The local room could not be confirmed");
        assertOwnerThread(room, task);
        // Accept the deliverable only. The attempt and its missing Turn remain unknown.
        return this.#commit(
          state,
          replaceTask(state.tasks, {
            ...task,
            status: "done",
            reason: "Verified manually by the room owner. The Turn outcome is unknown.",
            evidence: params.evidence,
          }),
        );
      });
    }
    if (task.status !== "review" || last?.status !== "completed") {
      fail("CONFLICT", "Only a task in review with a completed Turn can be accepted");
    }
    const { reason: _reason, ...rest } = task;
    return this.#commit(
      state,
      replaceTask(state.tasks, { ...rest, status: "done", evidence: params.evidence }),
    );
  }

  async #commit(state: RoomTaskState, tasks: RoomTask[]): Promise<RoomTasksResult> {
    const next: RoomTaskState = { ...state, revision: state.revision + 1, tasks: settle(tasks) };
    await this.#store.save(next);
    state.revision = next.revision;
    state.tasks = next.tasks;
    return result(next, false);
  }
}

function result(state: RoomTaskState, readOnly: boolean): RoomTasksResult {
  return { roomId: state.roomId, revision: state.revision, readOnly, tasks: state.tasks };
}

function requireRevision(state: RoomTaskState, revision: number): void {
  if (revision !== state.revision) fail("CONFLICT", "Room tasks changed; reload and retry");
}

function findTask(state: RoomTaskState, taskId: string): RoomTask {
  return (
    state.tasks.find((task) => task.id === taskId) ?? fail("INVALID_ARGUMENT", "Task not found")
  );
}

function replaceTask(tasks: RoomTask[], replacement: RoomTask): RoomTask[] {
  return tasks.map((task) => (task.id === replacement.id ? replacement : task));
}

/** Keep prerequisites of the incoming task, stored plans and frozen attempts on the board. */
function archiveCandidate(state: RoomTaskState, incoming: RoomTask): RoomTask | undefined {
  const referenced = new Set(incoming.dependsOn);
  for (const task of [...state.tasks, ...state.archivedTasks]) {
    for (const id of task.dependsOn) referenced.add(id);
    for (const attempt of task.attempts) {
      for (const id of attempt.step?.dependsOn ?? []) referenced.add(id);
    }
  }
  return state.tasks.find(
    (task) =>
      FINISHED.has(task.status) && !referenced.has(task.id) && !task.attempts.some(isUnresolved),
  );
}

function draftOf(task: RoomTask): RoomTaskDraft {
  return {
    ownerId: task.ownerId,
    deliverable: task.deliverable,
    check: task.check,
    paths: [...task.paths],
    dependsOn: [...task.dependsOn],
  };
}

/**
 * Resolve the task owner from an explicit seat. Only an active, local seat qualifies; handles,
 * former Threads and the room leader are never consulted.
 */
function ownerSeat(room: GroupRoom, ownerId: string): GroupMember {
  const member = room.members.find((candidate) => candidate.memberId === ownerId);
  if (!member || member.status !== "active")
    fail("INVALID_ARGUMENT", "The owner must be an active room member");
  if (member.hostId !== undefined || member.remote !== undefined) {
    fail("UNSUPPORTED", "Remote members cannot own room tasks yet");
  }
  assertSingleSeat(room, member);
  return member;
}

/**
 * Duplicate owners: a task has exactly one owner seat. Reject when another live seat is bound to
 * the same Thread, because a start would then reach a Thread that more than one seat claims.
 */
function assertSingleSeat(room: GroupRoom, member: GroupMember): void {
  const shared = room.members.some(
    (other) =>
      other.memberId !== member.memberId &&
      other.status !== "removed" &&
      other.hostId === undefined &&
      other.threadId === member.threadId,
  );
  if (shared) fail("CONFLICT", "More than one room seat claims the owner Thread");
}

function assertOwnerThread(room: GroupRoom, task: RoomTask): void {
  if (ownerSeat(room, task.ownerId).threadId !== task.ownerThreadId) {
    fail("CONFLICT", "The owner seat now uses a different Thread; edit the task to reassign it");
  }
}

/** Each seat owns at most one task that is not done or stopped in a room. */
function assertOneUnfinished(tasks: RoomTask[], ownerId: string, taskId: string): void {
  if (
    tasks.some(
      (task) => task.id !== taskId && task.ownerId === ownerId && !FINISHED.has(task.status),
    )
  ) {
    fail("CONFLICT", "This seat already owns an unfinished task in the room");
  }
}

function validateDependencies(tasks: RoomTask[], taskId: string, draft: RoomTaskDraft): void {
  const known = new Set(tasks.map((task) => task.id));
  for (const dependency of draft.dependsOn) {
    if (dependency === taskId) fail("INVALID_ARGUMENT", "A task cannot depend on itself");
    if (!known.has(dependency)) fail("INVALID_ARGUMENT", "Unknown prerequisite task");
  }
  const edges = new Map(tasks.map((task) => [task.id, task.dependsOn]));
  edges.set(taskId, draft.dependsOn);
  // A cycle through the edited task exists iff the task is reachable from its own prerequisites.
  const seen = new Set<string>();
  const stack = [...draft.dependsOn];
  while (stack.length > 0) {
    const next = stack.pop()!;
    if (next === taskId) fail("INVALID_ARGUMENT", "Task prerequisites form a cycle");
    if (seen.has(next)) continue;
    seen.add(next);
    stack.push(...(edges.get(next) ?? []));
  }
}

function dependenciesDone(tasks: RoomTask[], task: RoomTask): boolean {
  const byId = new Map(tasks.map((candidate) => [candidate.id, candidate]));
  return task.dependsOn.every((id) => byId.get(id)?.status === "done");
}

/** Derive Waiting/Ready for idle tasks; a stopped, failed or unfinished prerequisite blocks. */
function settle(tasks: RoomTask[]): RoomTask[] {
  return tasks.map((task) => {
    if (task.status !== "waiting" && task.status !== "ready") return task;
    const status = dependenciesDone(tasks, task) ? "ready" : "waiting";
    return status === task.status ? task : { ...task, status };
  });
}

/** Built from the frozen step only: no room transcript or private context is forwarded. */
function dispatchMessage(
  room: GroupRoom,
  taskId: string,
  sourceSeq: number,
  step: RoomTaskDraft,
): string {
  const lines = [
    `Room task from "${room.title}" (task ${taskId}, source message #${sourceSeq}).`,
    `Deliverable: ${step.deliverable}`,
    `Completion check: ${step.check}`,
    step.paths.length > 0
      ? `Allowed paths: ${step.paths.join(", ")}`
      : "Allowed paths: none specified",
    "When finished, report the evidence that the completion check passes.",
  ];
  return lines.join("\n");
}
