import type { JsonObject, JsonValue } from "@codexhost/protocol-core";
import type {
  NativeThreadProgress as NativeThreadProgressSnapshot,
  NativeThreadProgressStage,
} from "@codexhost/shared-contracts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const isNonNegative = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
/** Largest timestamp a JS `Date` can represent. */
const MAX_DATE_MS = 8.64e15;
/** A native millisecond value that is finite, non-negative and representable as a date. */
const isDateMs = (value: unknown): value is number => isNonNegative(value) && value <= MAX_DATE_MS;

/** Tool-like Items whose explicit start event confirms real execution. Output-only
 * Items (`functionCallOutput`) and deltas never count as a tool start. */
const TOOL_ITEM_TYPES: ReadonlySet<string> = new Set([
  "commandExecution",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "webSearch",
  "collabAgentToolCall",
  "subAgentActivity",
  "imageGeneration",
  "contextCompaction",
]);

/** Native server requests that mean the Turn is waiting for the user. */
const WAITING_REQUEST_METHODS: ReadonlySet<string> = new Set([
  "item/commandExecution/requestApproval",
  "item/fileChange/requestApproval",
  "item/tool/requestUserInput",
  "mcpServer/elicitation/request",
]);

interface SleepState {
  itemId?: string;
  /** Native start time of the wait; absent when the event reported none or an invalid one. */
  startedAtMs?: number;
  durationMs?: number;
  expectedWakeAtMs?: number;
}

interface ThreadProgressState {
  readonly threadId: string;
  turnId?: string;
  stage?: NativeThreadProgressStage;
  atMs?: number;
  sleep?: SleepState;
  endedTurnIds: Set<string>;
  pendingRequests: Map<string, number>;
  awaitingFlags: boolean;
  awaitingSince?: number;
  /** Set after an explicit idle/terminal status; late events must not reopen it. */
  inactive: boolean;
}

function requestKey(id: string | number): string {
  return JSON.stringify([typeof id, id]);
}

function threadIdOf(params: JsonObject): string | undefined {
  if (typeof params.threadId === "string" && params.threadId.length > 0) return params.threadId;
  const item = isRecord(params.item) ? params.item : undefined;
  if (item && typeof item.threadId === "string" && item.threadId.length > 0) return item.threadId;
  return undefined;
}

function turnIdOf(params: JsonObject): string | undefined {
  return typeof params.turnId === "string" && params.turnId.length > 0 ? params.turnId : undefined;
}

/**
 * Volatile, process-local progress for active native Codex Turns. It records only
 * explicit native events (item lifecycle, waiting status, interactions); connection
 * heartbeats, deltas, output-only Items, and snapshot reads never refresh it.
 */
export class NativeThreadProgress {
  readonly #states = new Map<string, ThreadProgressState>();
  readonly #requestThreads = new Map<string, string>();
  /** Per-Thread sequence of live events that changed progress state. */
  readonly #revisions = new Map<string, number>();
  #revisionSequence = 0;

  #touch(threadId: string): void {
    this.#revisions.set(threadId, ++this.#revisionSequence);
  }

  #state(threadId: string): ThreadProgressState {
    let state = this.#states.get(threadId);
    if (!state) {
      state = {
        threadId,
        endedTurnIds: new Set(),
        pendingRequests: new Map(),
        awaitingFlags: false,
        inactive: false,
      };
      this.#states.set(threadId, state);
    }
    return state;
  }

  #clearProgress(state: ThreadProgressState): void {
    delete state.turnId;
    delete state.stage;
    delete state.atMs;
    delete state.sleep;
    state.awaitingFlags = false;
    delete state.awaitingSince;
    this.#clearPending(state);
  }

  #clearPending(state: ThreadProgressState): void {
    for (const key of state.pendingRequests.keys())
      if (this.#requestThreads.get(key) === state.threadId) this.#requestThreads.delete(key);
    state.pendingRequests.clear();
  }

  #clearThreadPending(threadId: string): void {
    for (const [key, owner] of this.#requestThreads) {
      if (owner === threadId) this.#requestThreads.delete(key);
    }
  }

  #rememberEnded(state: ThreadProgressState, turnId: string): void {
    if (!turnId) return;
    state.endedTurnIds.add(turnId);
    while (state.endedTurnIds.size > 16) {
      const oldest = state.endedTurnIds.values().next().value;
      if (oldest === undefined) break;
      state.endedTurnIds.delete(oldest);
    }
  }

  #acceptTurnEvent(threadId: string, turnId: string): ThreadProgressState | undefined {
    const state = this.#state(threadId);
    if (state.inactive || state.endedTurnIds.has(turnId)) return undefined;
    if (state.turnId === undefined) {
      state.turnId = turnId;
      this.#touch(threadId);
      return state;
    }
    return state.turnId === turnId ? state : undefined;
  }

  #setProgress(
    state: ThreadProgressState,
    stage: NativeThreadProgressStage,
    atMs: number,
    options?: { keepSleep?: boolean },
  ): void {
    if (!options?.keepSleep) delete state.sleep;
    state.stage = stage;
    state.atMs = atMs;
    this.#touch(state.threadId);
  }

  /** Only the native start time is trusted for a sleep; the time the event was
   * received never stands in for it. */
  #startSleep(
    state: ThreadProgressState,
    item: Record<string, unknown>,
    nativeStartedAtMs: number | undefined,
  ): void {
    const durationMs = isDateMs(item.durationMs) ? item.durationMs : undefined;
    const itemId = typeof item.id === "string" && item.id.length > 0 ? item.id : undefined;
    const sum =
      nativeStartedAtMs !== undefined && durationMs !== undefined
        ? nativeStartedAtMs + durationMs
        : undefined;
    state.sleep = {
      ...(itemId !== undefined ? { itemId } : {}),
      ...(nativeStartedAtMs !== undefined ? { startedAtMs: nativeStartedAtMs } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(isDateMs(sum) ? { expectedWakeAtMs: sum } : {}),
    };
    this.#touch(state.threadId);
  }

  #awaitingSince(state: ThreadProgressState, receivedAtMs: number): void {
    state.awaitingSince ??= receivedAtMs;
  }

  #recomputeAwaiting(state: ThreadProgressState): void {
    if (!state.awaitingFlags && state.pendingRequests.size === 0) delete state.awaitingSince;
  }

  #observeWaitingRequest(threadId: string, requestId: string | number, receivedAtMs: number) {
    const state = this.#state(threadId);
    const key = requestKey(requestId);
    state.pendingRequests.set(key, receivedAtMs);
    this.#requestThreads.set(key, threadId);
    this.#awaitingSince(state, receivedAtMs);
  }

  #observeResolved(threadId: string | undefined, requestId: unknown): void {
    if (typeof requestId !== "string" && typeof requestId !== "number") return;
    const key = requestKey(requestId);
    const owner = threadId ?? this.#requestThreads.get(key);
    if (owner === undefined) return;
    this.#requestThreads.delete(key);
    const state = this.#states.get(owner);
    if (!state) return;
    if (state.pendingRequests.delete(key)) this.#touch(owner);
    this.#recomputeAwaiting(state);
  }

  #observeItem(
    threadId: string,
    turnId: string,
    method: "item/started" | "item/completed",
    params: JsonObject,
    receivedAtMs: number,
  ): void {
    if (!isRecord(params.item)) return;
    const item = params.item;
    const itemType = typeof item.type === "string" ? item.type : undefined;
    if (itemType === undefined) return;
    if (itemType === "userMessage" || itemType === "hookPrompt" || itemType === "reasoning") return;
    const state = this.#acceptTurnEvent(threadId, turnId);
    if (!state) return;
    const nativeStartedAtMs = isDateMs(params.startedAtMs)
      ? params.startedAtMs
      : isDateMs(item.startedAtMs)
        ? item.startedAtMs
        : undefined;
    const startedAtMs = nativeStartedAtMs ?? receivedAtMs;
    const completedAtMs = isNonNegative(params.completedAtMs)
      ? params.completedAtMs
      : isNonNegative(item.completedAtMs)
        ? item.completedAtMs
        : receivedAtMs;
    if (method === "item/started") {
      if (itemType === "sleep") {
        this.#startSleep(state, item, nativeStartedAtMs);
        return;
      }
      if (TOOL_ITEM_TYPES.has(itemType)) {
        this.#setProgress(state, "toolStarted", startedAtMs);
        return;
      }
      if (itemType === "agentMessage" || itemType === "plan") {
        this.#setProgress(state, "replyStarted", startedAtMs);
        return;
      }
      // Output-only Items (such as functionCallOutput) and deltas never confirm a start.
      return;
    }
    if (itemType === "sleep") {
      const itemId = typeof item.id === "string" ? item.id : undefined;
      if (
        state.sleep?.itemId !== undefined &&
        itemId !== undefined &&
        state.sleep.itemId !== itemId
      )
        return;
      this.#setProgress(state, "toolCompleted", completedAtMs);
      return;
    }
    if (TOOL_ITEM_TYPES.has(itemType)) {
      this.#setProgress(
        state,
        itemType === "commandExecution" ? "commandCompleted" : "toolCompleted",
        completedAtMs,
      );
      return;
    }
    if (itemType === "agentMessage" || itemType === "plan") {
      this.#setProgress(state, "replyReceived", completedAtMs);
    }
  }

  #observeStatus(threadId: string, status: unknown, flags: unknown, receivedAtMs: number): void {
    if (!isRecord(status) || typeof status.type !== "string") return;
    if (status.type !== "active") {
      const state = this.#state(threadId);
      const changed =
        !state.inactive ||
        state.turnId !== undefined ||
        state.stage !== undefined ||
        state.atMs !== undefined ||
        state.sleep !== undefined ||
        state.awaitingFlags ||
        state.awaitingSince !== undefined ||
        state.pendingRequests.size > 0;
      if (state.turnId !== undefined) this.#rememberEnded(state, state.turnId);
      this.#clearProgress(state);
      this.#clearThreadPending(threadId);
      state.inactive = true;
      if (changed) this.#touch(threadId);
      return;
    }
    const existing = this.#states.get(threadId);
    const state = this.#state(threadId);
    let changed = existing === undefined;
    if (state.inactive) {
      state.inactive = false;
      changed = true;
    }
    const waiting =
      Array.isArray(flags) &&
      flags.some((flag) => flag === "waitingOnApproval" || flag === "waitingOnUserInput");
    if (waiting) {
      if (!state.awaitingFlags) {
        state.awaitingFlags = true;
        this.#awaitingSince(state, receivedAtMs);
        changed = true;
      }
    } else if (state.awaitingFlags) {
      state.awaitingFlags = false;
      this.#recomputeAwaiting(state);
      changed = true;
    }
    if (changed) this.#touch(threadId);
  }

  observe(value: JsonValue, receivedAtMs: number = Date.now()): void {
    if (!isRecord(value) || typeof value.method !== "string") return;
    const method = value.method;
    const params = isRecord(value.params) ? (value.params as JsonObject) : undefined;
    if (method === "serverRequest/resolved") {
      if (!params) return;
      const threadId = threadIdOf(params);
      this.#observeResolved(threadId, params.requestId);
      return;
    }
    if (!params) return;
    const threadId = threadIdOf(params);
    if (method === "thread/closed" || method === "thread/deleted") {
      if (!threadId) return;
      this.#touch(threadId);
      this.#states.delete(threadId);
      this.#clearThreadPending(threadId);
      return;
    }
    const requestId = value.id;
    if (
      (typeof requestId === "string" || typeof requestId === "number") &&
      WAITING_REQUEST_METHODS.has(method) &&
      threadId !== undefined
    ) {
      // A request that names its Turn passes the same gate as Item events, so a
      // late request from an ended or superseded Turn cannot mark the new Turn
      // as waiting.
      const turnId = turnIdOf(params);
      if (turnId === undefined || this.#acceptTurnEvent(threadId, turnId)) {
        this.#observeWaitingRequest(threadId, requestId, receivedAtMs);
        this.#touch(threadId);
      }
      return;
    }
    if (!threadId) return;
    if (method === "turn/started") {
      const turn = isRecord(params.turn) ? params.turn : undefined;
      const turnId =
        turn && typeof turn.id === "string" && turn.id.length > 0 ? turn.id : undefined;
      if (!turnId) return;
      const state = this.#state(threadId);
      if (state.endedTurnIds.has(turnId)) return;
      if (state.turnId === turnId) {
        if (!state.inactive) return;
        state.inactive = false;
        this.#touch(threadId);
        return;
      }
      this.#clearProgress(state);
      state.turnId = turnId;
      state.inactive = false;
      this.#touch(threadId);
      return;
    }
    if (method === "turn/completed") {
      const turn = isRecord(params.turn) ? params.turn : undefined;
      const turnId =
        turn && typeof turn.id === "string" && turn.id.length > 0 ? turn.id : undefined;
      const state = this.#states.get(threadId);
      if (!state) {
        if (turnId) {
          const created = this.#state(threadId);
          this.#rememberEnded(created, turnId);
          created.inactive = true;
          this.#touch(threadId);
        }
        return;
      }
      if (turnId && state.turnId !== undefined && state.turnId !== turnId) {
        // A late completion for an older Turn must not clear the new Turn.
        this.#rememberEnded(state, turnId);
        this.#touch(threadId);
        return;
      }
      if (turnId) this.#rememberEnded(state, turnId);
      this.#clearProgress(state);
      state.inactive = true;
      this.#clearThreadPending(threadId);
      this.#touch(threadId);
      return;
    }
    if (method === "thread/status/changed") {
      this.#observeStatus(
        threadId,
        params.status,
        isRecord(params.status) ? params.status.activeFlags : undefined,
        receivedAtMs,
      );
      return;
    }
    if (method === "item/started" || method === "item/completed") {
      const turnId = turnIdOf(params);
      if (!turnId) return;
      this.#observeItem(threadId, turnId, method, params, receivedAtMs);
    }
  }

  /** A confirmed response answered this native request; clear its waiting marker
   * without changing other progress. Unknown or already-cleared requests are a no-op. */
  observeRequestAnswered(requestId: string | number): void {
    this.#observeResolved(undefined, requestId);
  }

  /** Current live-event revision of a Thread; snapshot reads capture it before
   * issuing their RPCs so stale results can be recognized afterwards. */
  revision(threadId: string): number {
    return this.#revisions.get(threadId) ?? 0;
  }

  /** Keep an explicit idle/snapshot status from being reopened by late native events.
   * A non-active snapshot is skipped when live events changed this Thread's progress
   * after the snapshot read began. */
  observeSnapshotStatus(threadId: string, statusType: string, expectedRevision: number): void {
    if (statusType === "active") {
      const state = this.#states.get(threadId);
      if (state?.inactive) state.inactive = false;
      return;
    }
    if (this.revision(threadId) !== expectedRevision) return;
    const state = this.#states.get(threadId);
    if (!state) return;
    if (state.turnId !== undefined) this.#rememberEnded(state, state.turnId);
    this.#clearProgress(state);
    this.#clearThreadPending(threadId);
    state.inactive = true;
  }

  /** Align progress ownership with the Turn that a restored snapshot reports as
   * in progress. Its start may never be replayed, so a different Turn replaces
   * the stale one; the read itself never counts as progress. */
  observeSnapshotActiveTurn(threadId: string, turnId: string, expectedRevision: number): void {
    if (this.revision(threadId) !== expectedRevision) return;
    const state = this.#state(threadId);
    if (state.turnId === turnId || state.endedTurnIds.has(turnId)) return;
    this.#clearProgress(state);
    state.turnId = turnId;
  }

  /** Reconnect/restart: sleep and waiting input can no longer be confirmed, so
   * fall back to the last confirmed progress event without guessing. */
  resetTransient(threadId?: string): void {
    const states =
      threadId === undefined ? [...this.#states.values()] : [this.#states.get(threadId)];
    for (const state of states) {
      if (!state) continue;
      const changed =
        state.sleep !== undefined ||
        state.awaitingFlags ||
        state.awaitingSince !== undefined ||
        state.pendingRequests.size > 0;
      delete state.sleep;
      state.awaitingFlags = false;
      delete state.awaitingSince;
      state.pendingRequests.clear();
      if (changed) this.#touch(state.threadId);
    }
    if (threadId === undefined) this.#requestThreads.clear();
    else this.#clearThreadPending(threadId);
  }

  snapshot(threadId: string): NativeThreadProgressSnapshot | undefined {
    const state = this.#states.get(threadId);
    if (!state) return undefined;
    const awaiting = state.awaitingFlags || state.pendingRequests.size > 0;
    let stage = state.stage;
    let atMs = state.atMs;
    if (awaiting && state.awaitingSince !== undefined) {
      stage = "awaitingInput";
      atMs = state.awaitingSince;
    } else if (state.sleep) {
      stage = "sleeping";
      atMs = state.sleep.startedAtMs;
    } else if (stage === "sleeping") {
      stage = undefined;
      atMs = undefined;
    }
    const { sleep } = state;
    const result: NativeThreadProgressSnapshot = {
      ...(state.turnId !== undefined ? { turnId: state.turnId } : {}),
      ...(stage !== undefined ? { stage } : {}),
      ...(atMs !== undefined ? { atMs } : {}),
      ...(sleep?.startedAtMs !== undefined
        ? {
            sleep: {
              ...(sleep.itemId !== undefined ? { itemId: sleep.itemId } : {}),
              startedAtMs: sleep.startedAtMs,
              ...(sleep.durationMs !== undefined ? { durationMs: sleep.durationMs } : {}),
              ...(sleep.expectedWakeAtMs !== undefined
                ? { expectedWakeAtMs: sleep.expectedWakeAtMs }
                : {}),
            },
          }
        : {}),
    };
    return result;
  }

  clear(): void {
    this.#states.clear();
    this.#requestThreads.clear();
    this.#revisions.clear();
  }
}
