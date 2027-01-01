import type { StoredThreadRecordV1, StoredTurnMappingV1 } from "@codexhost/mapping-store";
import type { HostEvent } from "@codexhost/harness-adapter";
import {
  CodexTurnProjector,
  type JsonObject,
  type JsonValue,
  type ProjectableHostEvent,
} from "@codexhost/protocol-core";
import {
  THREAD_MANUAL_COMPACTION_STARTED_METHOD,
  type HostInteractionId,
  type HostItemId,
  type HostTurnId,
} from "@codexhost/shared-contracts";

import type { ExternalThread, ExternalThreadRuntime } from "./external-thread-runtime.js";
import { isLiveOnlyThread } from "./external-thread-live-only.js";
import { firstUserMessagePreview } from "./external-thread-preview.js";
import type { ExternalThreadQueue } from "./external-thread-queue.js";
import {
  externalThreadValue,
  type ExternalThreadRepository,
  type FailedTurn,
} from "./external-thread-repository.js";
import { ownTurns } from "./external-thread-side-chat.js";
import type { ExternalTurnSteering } from "./external-turn-steering.js";

export interface ProjectedTurn {
  projector: CodexTurnProjector;
  startedAtMs?: number;
  pendingPreview?: string;
}

/** A live Thread can display a preview before a successful Turn supplies the durable one. */
export function activePreviewFields(thread: ExternalThread): { preview?: string } {
  if (thread.record.preview !== undefined) return {};
  const preview =
    thread.retainedPreview ??
    (thread.activeTurnId
      ? thread.projectedTurns.get(thread.activeTurnId)?.pendingPreview
      : undefined);
  return preview ? { preview } : {};
}

export type ExternalThreadActiveFlag = "waitingOnApproval" | "waitingOnUserInput";
export type ExternalThreadStatus =
  { type: "active"; activeFlags: ExternalThreadActiveFlag[] } | { type: "idle" };
export type LiveFailedTurn = { failure: FailedTurn; items: JsonObject[]; error?: JsonObject };

function isJsonObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function userMessageKey(item: JsonObject): string {
  if (!Array.isArray(item.content)) return "";
  return JSON.stringify(
    item.content.map((part) =>
      isJsonObject(part) && part.type === "text" && typeof part.text === "string"
        ? { type: "text", text: part.text }
        : part,
    ),
  );
}

/** Overlay Host failures without reordering Native Turns. Only live memory supplies Items. */
export function withFailedTurns(
  native: JsonObject[],
  failures: readonly FailedTurn[],
  live: ReadonlyMap<string, LiveFailedTurn> | undefined,
): JsonObject[] {
  if (!failures.length) return native;
  const turns = [...native];
  const insertedAfter = new Map<string | undefined, string>();
  for (const failure of failures) {
    const index = turns.findIndex(({ id }) => id === failure.hostTurnId);
    const original = turns[index];
    const items = Array.isArray(original?.items) ? [...original.items] : [];
    const nativeCount = items.length;
    const matchedNative = new Set<number>();
    for (const item of live?.get(failure.hostTurnId)?.items ?? []) {
      if (item.type === "userMessage") {
        const key = userMessageKey(item);
        const matched = items.findIndex(
          (existing, i) =>
            i < nativeCount &&
            !matchedNative.has(i) &&
            isJsonObject(existing) &&
            existing.type === "userMessage" &&
            userMessageKey(existing) === key,
        );
        if (matched !== -1) {
          matchedNative.add(matched);
          continue;
        }
        items.push(item);
        continue;
      }
      if (item.type === "agentMessage" && typeof item.text === "string") {
        const text = item.text;
        const covered = items.findIndex(
          (existing, i) =>
            i < nativeCount &&
            !matchedNative.has(i) &&
            isJsonObject(existing) &&
            existing.type === "agentMessage" &&
            typeof existing.text === "string" &&
            existing.text.startsWith(text),
        );
        if (covered !== -1) {
          matchedNative.add(covered);
          continue;
        }
        const prefix = items.findIndex(
          (existing, i) =>
            i < nativeCount &&
            !matchedNative.has(i) &&
            isJsonObject(existing) &&
            existing.type === "agentMessage" &&
            typeof existing.text === "string" &&
            text.startsWith(existing.text),
        );
        if (prefix !== -1) {
          matchedNative.add(prefix);
          items[prefix] = { ...(items[prefix] as JsonObject), text };
          continue;
        }
        items.push(item);
      }
    }
    const failed = {
      startedAt: null,
      completedAt: null,
      durationMs: null,
      ...original,
      id: failure.hostTurnId,
      items,
      status: "failed",
      error:
        live?.get(failure.hostTurnId)?.error ??
        (isJsonObject(original?.error)
          ? original.error
          : {
              message:
                failure.error === "authenticationRequired"
                  ? "External Harness authentication required during execution; sign in and retry"
                  : "External Harness failed during execution",
            }),
    };
    if (original) {
      turns[index] = failed;
    } else {
      const anchor = insertedAfter.get(failure.afterTurnId) ?? failure.afterTurnId;
      const boundary = anchor === undefined ? -1 : turns.findIndex(({ id }) => id === anchor);
      turns.splice(boundary + 1, 0, failed);
    }
    insertedAfter.set(failure.afterTurnId, failure.hostTurnId);
  }
  return turns;
}

export type HostFailedTurnStatus = "none" | "unconfirmed" | "prunable";

/** Retain only live user/assistant message Items when recording a failed Turn in memory. */
export function liveFailedTurnItems(turn: JsonObject): JsonObject[] {
  return Array.isArray(turn.items)
    ? turn.items.filter(
        (item): item is JsonObject =>
          isJsonObject(item) && (item.type === "userMessage" || item.type === "agentMessage"),
      )
    : [];
}

/** Merge durable and live failed Turns in order even if a live store write failed. */
export function orderedFailedTurns(
  record: StoredThreadRecordV1,
  live: ReadonlyMap<string, LiveFailedTurn> | undefined,
): FailedTurn[] {
  const durable = record.failedTurns ?? [];
  if (!live?.size) return durable;
  return [
    ...durable.filter(({ hostTurnId }) => !live.has(hostTurnId)),
    ...Array.from(live.values(), ({ failure }) => failure),
  ];
}

/** Classify whether a Turn is a known Host failure and whether its native identity is still pending. */
export function classifyHostFailedTurn(
  record: StoredThreadRecordV1,
  live: ReadonlyMap<string, LiveFailedTurn> | undefined,
  turnId: string,
): HostFailedTurnStatus {
  const liveEntry = live?.get(turnId);
  const storedEntry = record.failedTurns?.find(({ hostTurnId }) => hostTurnId === turnId);
  if (!liveEntry && !storedEntry) return "none";
  if (
    liveEntry?.failure.submissionId ||
    record.failedTurnSubmissions?.[turnId as HostTurnId] !== undefined
  ) {
    return "unconfirmed";
  }
  return "prunable";
}

/** Drop undone or explicitly removed live failures and refresh retained nativeTurnRef links. */
export function pruneLiveFailures(
  live: Map<string, LiveFailedTurn> | undefined,
  previousMappings: readonly StoredTurnMappingV1[],
  retainedMappings: readonly StoredTurnMappingV1[],
  extraRemovedIds?: ReadonlySet<string>,
): void {
  if (!live) return;
  const undone = new Set<string>(
    previousMappings.slice(retainedMappings.length).map(({ hostTurnId }) => hostTurnId),
  );
  for (const [id, entry] of live) {
    const { afterTurnId } = entry.failure;
    if (extraRemovedIds?.has(id) || undone.has(id) || (afterTurnId && undone.has(afterTurnId))) {
      live.delete(id);
    } else {
      entry.failure = {
        ...entry.failure,
        nativeTurnRef: retainedMappings.find(({ hostTurnId }) => hostTurnId === id)?.nativeTurnRef,
      };
    }
  }
}

/** Update in-memory Thread state after pruning Host-only failed Turns. */
export function applyHostFailedTurnPrune(
  current: ExternalThread,
  record: StoredThreadRecordV1,
  live: Map<string, LiveFailedTurn> | undefined,
  ids: readonly HostTurnId[],
  running: boolean,
): JsonObject {
  const removeFailedTurnIds = new Set<string>(ids);
  pruneLiveFailures(live, current.record.turnMappings, record.turnMappings, removeFailedTurnIds);
  const turns = current.turns.filter(
    (turn) => typeof turn.id !== "string" || !removeFailedTurnIds.has(turn.id),
  );
  if (current.projectedTerminalTurnId && removeFailedTurnIds.has(current.projectedTerminalTurnId)) {
    current.projectedTerminalTurnId = null;
  }
  const own = ownTurns(record, turns);
  if (current.retainedPreview && record.preview === undefined) {
    const preview = firstUserMessagePreview(own);
    if (preview) current.retainedPreview = preview;
    else if (!own.length) delete current.retainedPreview;
  }
  current.record = record;
  current.turns = turns;
  current.thread = externalThreadValue({
    record,
    turns: own,
    fallbackPreview: current.retainedPreview,
    sessionId: current.sessionId,
    running,
  });
  return current.thread;
}

/** Harness events that belong to one Turn, as opposed to Session, usage and subagent events. */
export type TurnScopedEvent = Exclude<
  HostEvent,
  {
    type:
      | "session.state.changed"
      | "session.title.changed"
      | "session.usage.changed"
      | "session.accountCredits.changed"
      | "usage.request"
      | "usage.request.timing"
      | "usage.history"
      | "subagent.state.changed"
      | "subagent.transcript.changed"
      | "session.faulted"
      | "turn.autonomous.completed";
  }
>;

export function projectedTurn(thread: ExternalThread, turnId: HostTurnId): ProjectedTurn {
  const projection = thread.projectedTurns.get(turnId);
  if (!projection) throw new Error("Harness output references an unknown Host Turn");
  return projection;
}

export function hasOpenDetachedItems(thread: ExternalThread): boolean {
  for (const { projector } of thread.projectedTurns.values()) {
    if (projector.hasOpenDetachedItems) return true;
  }
  return false;
}

/** Resource lifetime includes independent commands, even while the Thread accepts input. */
export function hasOpenDetachedCommands(thread: ExternalThread): boolean {
  for (const { projector } of thread.projectedTurns.values()) {
    if (projector.hasOpenDetachedCommands) return true;
  }
  return false;
}

/** One foreground decision for live status, history refresh and queued input. */
export function externalThreadActive(
  thread: ExternalThread,
  hasRunningSubagents: boolean,
): boolean {
  if (thread.running || hasRunningSubagents) return true;
  for (const { projector } of thread.projectedTurns.values()) {
    if (projector.hasBlockingDetachedCommands) return true;
  }
  return false;
}

export async function waitForTurnResponse(
  thread: ExternalThread,
  turnId: HostTurnId,
): Promise<void> {
  await thread.responseGates.get(turnId)?.promise;
}

/** The Host state and collaborators that Turn projection writes through. */
export interface ExternalTurnProjectionHost {
  writeJson(value: JsonValue): Promise<void>;
  readonly repository: Pick<
    ExternalThreadRepository,
    "getDelegationByChild" | "setDelegationStatus"
  >;
  readonly steering: Pick<
    ExternalTurnSteering,
    "hasPending" | "finishPendingAdmission" | "terminal" | "wasInterrupted"
  >;
  onFinalAgentMessage?(
    thread: ExternalThread,
    turnId: HostTurnId,
    itemId: HostItemId,
    text: string,
    wireItems: readonly JsonObject[],
  ): void;
  onTurnCompleted?(thread: ExternalThread, turn: JsonObject): void;
  onThreadCompacted?(thread: ExternalThread): void;
  readonly queue: Pick<ExternalThreadQueue, "pause">;
  /** Turns started by an explicit /compact command, announced when compaction begins. */
  readonly manualCompactionTurns: WeakMap<ExternalThread, HostTurnId>;
  foldSettledItem(
    thread: ExternalThread,
    turn: JsonObject,
    projector: CodexTurnProjector,
    wireItemId: HostItemId,
  ): JsonObject;
  outputFailed(thread: ExternalThread): void;
  submitPrewarm(thread: ExternalThread): Promise<boolean>;
  notifyExternalThreadStarted(thread: JsonObject): Promise<void>;
  touchThread(thread: ExternalThread): Promise<void>;
  persistTerminalIdentity(
    thread: ExternalThread,
    event: Parameters<ExternalThreadRuntime["persistTerminalIdentity"]>[1],
    timing?: Parameters<ExternalThreadRuntime["persistTerminalIdentity"]>[2],
    preview?: Parameters<ExternalThreadRuntime["persistTerminalIdentity"]>[3],
  ): Promise<Error | null>;
  retainFailedTurn(...args: Parameters<ExternalThreadRuntime["retainFailedTurn"]>): Promise<void>;
  captureCompletedPreview(thread: ExternalThread, turn: JsonObject): Promise<void>;
  resolveDesktopApproval(interactionId: HostInteractionId, thread: ExternalThread): Promise<void>;
  resolveDesktopQuestion(interactionId: HostInteractionId, thread: ExternalThread): Promise<void>;
  retireSharedQuestions(
    thread: ExternalThread,
    turnId: HostTurnId,
    preserveDetached: boolean,
    syncStatus?: boolean,
  ): Promise<void>;
  closeTurnQuestions(
    thread: ExternalThread,
    turnId: HostTurnId,
    preserveDetached: boolean,
  ): Promise<void>;
  setThreadStatus(thread: ExternalThread, status: ExternalThreadStatus): Promise<void>;
  signalActiveWorkChanged(): void;
  hasRunningSubagents(parentThreadId: string): boolean;
  publishExternalQueue(threadId: string): Promise<void>;
  startNextQueuedExternalTurn(thread: ExternalThread): Promise<void>;
}

/**
 * Projects the Harness events of one external Turn into Codex UI messages, and settles the
 * Thread's Turn state, delegation status, steering and queue when the Turn completes.
 */
export class ExternalTurnProjection {
  readonly #host: ExternalTurnProjectionHost;

  constructor(host: ExternalTurnProjectionHost) {
    this.#host = host;
  }

  async project(thread: ExternalThread, input: TurnScopedEvent): Promise<void> {
    let event = input;
    if (event.type === "turn.autonomous.started") {
      if (thread.running || thread.activeTurnId) {
        throw new Error("External autonomous Turn started while another Turn is active");
      }
      const startedAtMs = Date.now();
      const projection: ProjectedTurn = {
        startedAtMs,
        projector: new CodexTurnProjector({
          threadId: thread.id,
          turnId: event.turnId,
          cwd: thread.cwd,
          startedAtMs,
          initialInput: event.input,
        }),
      };
      thread.running = true;
      thread.activeTurnId = event.turnId;
      thread.autonomousTurnSequence += 1;
      thread.projectedTerminalTurnId = null;
      thread.projectedTurns.set(event.turnId, projection);
      thread.responseGates.set(event.turnId, {
        promise: Promise.resolve(),
        resolve: () => undefined,
      });
      if (thread.clientCommand) thread.clientCommand.subsequentTurnId ??= event.turnId;
      // Real native work is no longer a disposable draft, even when it was
      // initiated by the Harness rather than a Desktop submission.
      if (thread.unsubmittedPrewarm && (await this.#host.submitPrewarm(thread))) {
        await this.#host.notifyExternalThreadStarted(thread.thread);
      }
      return;
    }

    if (event.type === "turn.completed" && thread.pendingSteerProjections.size > 0) {
      await Promise.allSettled([...thread.pendingSteerProjections]);
    }
    const projection = projectedTurn(thread, event.turnId);
    await waitForTurnResponse(thread, event.turnId);
    if (
      event.type === "interaction.closed" &&
      thread.ignoredInteractionIds.delete(event.interactionId)
    ) {
      return;
    }
    if (event.type === "interaction.closed") {
      await this.#host.resolveDesktopApproval(event.interactionId, thread);
      await this.#host.resolveDesktopQuestion(event.interactionId, thread);
    }
    // agy uses the same ACP prompt for slash commands and conversation. Only
    // promote output backed by a new native user Turn, not local command text.
    const conversationalCommand =
      event.type === "turn.completed" &&
      thread.clientCommand?.turn.id === event.turnId &&
      thread.harnessId === "antigravity" &&
      this.#host.manualCompactionTurns.get(thread) !== event.turnId &&
      event.outcome.status === "succeeded" &&
      event.nativeTurnRef !== undefined &&
      [...projection.projector.foregroundWireItems().values()].some(
        (item) => item.type === "agentMessage" && typeof item.text === "string" && item.text.trim(),
      );
    const ephemeralTurn =
      event.type === "turn.completed"
        ? event.ephemeral === true ||
          (thread.ephemeralTurnIds.has(event.turnId) && !conversationalCommand)
        : thread.ephemeralTurnIds.has(event.turnId);
    let terminalCoreUpdated = false;
    if (event.type === "turn.completed" && !ephemeralTurn) {
      const completedAtMs = Date.now();
      const startedAtMs = projection.startedAtMs ?? completedAtMs;
      const preview =
        event.outcome.status === "succeeded" && thread.record.preview === undefined
          ? firstUserMessagePreview([
              { ...projection.projector.snapshotTurn(), status: "completed" },
            ])
          : undefined;
      const persistenceError = await this.#host.persistTerminalIdentity(
        thread,
        event,
        {
          startedAtMs,
          completedAtMs: Math.max(startedAtMs, completedAtMs),
        },
        preview,
      );
      if (event.nativeTurnRef && !persistenceError) {
        terminalCoreUpdated = true;
      }
      if (persistenceError) {
        this.#host.outputFailed(thread);
        event = {
          type: "turn.completed",
          turnId: event.turnId,
          ...(event.nativeTurnRef ? { nativeTurnRef: event.nativeTurnRef } : {}),
          outcome: {
            status: "failed",
            error: {
              code: "internalError",
              message: "External Turn identity could not be persisted",
              retryable: false,
            },
          },
        };
      }
    }
    const result = projection.projector.project(event as ProjectableHostEvent);
    if (event.type === "turn.completed") {
      // Both Question kinds follow the final outcome, after the identity rewrite above.
      const preserveDetached = event.outcome.status === "succeeded";
      await this.#host.retireSharedQuestions(thread, event.turnId, preserveDetached);
      await this.#host.closeTurnQuestions(thread, event.turnId, preserveDetached);
    }
    // Desktop drops Turn events for unknown Threads. Submitted prewarms may still
    // be waiting for their Native identity when their first Turn starts.
    if (!thread.unsubmittedPrewarm && result.messages.length > 0) {
      await this.#host.notifyExternalThreadStarted(thread.thread);
    }
    if (
      event.type === "item.background.started" ||
      (projection.projector.completed &&
        (event.type === "item.updated" || event.type === "item.completed"))
    ) {
      const updatedAt = Math.floor(Date.now() / 1000);
      thread.thread.updatedAt = updatedAt;
      thread.thread.recencyAt = updatedAt;
    }
    if (event.type === "turn.started") {
      if (thread.clientCommand && !ephemeralTurn)
        thread.clientCommand.subsequentTurnId ??= event.turnId;
      // A successor Turn ends the attribution window of every earlier Turn.
      this.#dropSettledTurnProjections(thread, event.turnId);
      // Not awaited: the write must not delay the Turn's first output.
      if (!ephemeralTurn) void this.#host.touchThread(thread);
      await this.#host.setThreadStatus(thread, { type: "active", activeFlags: [] });
    }
    let completedTurnSnapshot: JsonObject | undefined;
    if (event.type === "turn.completed") {
      if (!result.completedTurn) throw new Error("Turn projector returned no completed Turn");
      const turn = projection.projector.snapshotTurn(result.completedTurn);
      completedTurnSnapshot = turn;
      if (thread.ephemeralTurnIds.delete(event.turnId)) {
        if (thread.clientCommand?.turn.id === event.turnId) {
          // Settle an already visible command card without repeating the reply in it.
          thread.clientCommand.turn = ephemeralTurn ? turn : { ...turn, items: [] };
        }
        this.#host.manualCompactionTurns.delete(thread);
      }
      if (!ephemeralTurn) {
        if (event.outcome.status === "failed") {
          await this.#host.retainFailedTurn(thread, event, turn);
          terminalCoreUpdated = true;
        }
        if (event.outcome.status === "succeeded" && thread.record.preview === undefined)
          await this.#host.captureCompletedPreview(thread, turn);
        if (thread.record.preview !== undefined) {
          delete thread.retainedPreview;
        } else if (projection.pendingPreview && event.outcome.status !== "succeeded") {
          thread.retainedPreview ??= projection.pendingPreview;
        }
        if (event.identityPending && !event.nativeTurnRef && event.outcome.status === "succeeded") {
          const pending = thread.pendingIdentityTurns.find(
            (entry) => entry.hostTurnId === event.turnId,
          );
          if (pending) pending.turn = turn;
        }
        thread.turns.push(turn);
        thread.projectedTerminalTurnId = event.turnId;
      }
      if (!isLiveOnlyThread(thread)) thread.historyHydrated = false;
      thread.running = false;
      thread.activeTurnId = null;
      this.#host.steering.finishPendingAdmission(thread.id, event.turnId, event.outcome);
      // Only touch when no terminal core write already updated updatedAt for this Turn.
      if (!ephemeralTurn && !terminalCoreUpdated) await this.#host.touchThread(thread);
      // Detached Items (native background commands) and idle background output
      // settle on the completed Turn later; keep its projector so late events
      // still project instead of failing on a missing Turn.
      this.#dropSettledTurnProjections(thread, event.turnId);
      thread.responseGates.delete(event.turnId);
      thread.pendingSteerProjections.clear();
      this.#host.signalActiveWorkChanged();
      const delegation = await this.#host.repository.getDelegationByChild(
        thread.record.hostThreadId,
        { includeDetached: true },
      );
      if (delegation) {
        const status =
          result.completedTurn.status === "failed"
            ? "failed"
            : result.completedTurn.status === "interrupted"
              ? "interrupted"
              : "completed";
        await this.#host.repository.setDelegationStatus(delegation.delegationId, status);
      }
    }
    if (
      event.type === "item.started" &&
      event.item.type === "contextCompaction" &&
      this.#host.manualCompactionTurns.get(thread) === event.turnId
    ) {
      // Only explicit /compact commands are manual; other commands can auto-compact.
      // Desktop labels a compaction manual only
      // through its own client registration, which must precede item/started.
      await this.#host.writeJson({
        method: THREAD_MANUAL_COMPACTION_STARTED_METHOD,
        params: { threadId: thread.id, turnId: event.turnId },
      });
    }
    if (event.type === "item.completed" && event.snapshot.item.type === "contextCompaction") {
      this.#host.onThreadCompacted?.(thread);
    }
    if (event.type === "item.completed" && projection.projector.completed) {
      const index = thread.turns.findIndex((turn) => turn.id === event.turnId);
      const existing = thread.turns[index];
      if (existing) {
        // A stale cache may still contain native-only Items from an earlier read.
        const updated = this.#host.foldSettledItem(
          thread,
          existing,
          projection.projector,
          result.settledWireItemId ?? event.snapshot.item.itemId,
        );
        thread.turns[index] = updated;
        const pending = thread.pendingIdentityTurns.find(
          (entry) => entry.hostTurnId === event.turnId,
        );
        if (pending) pending.turn = updated;
        if (!isLiveOnlyThread(thread)) thread.historyHydrated = false;
      }
      if (
        !projection.projector.hasOpenDetachedItems &&
        event.turnId !== thread.projectedTerminalTurnId
      )
        thread.projectedTurns.delete(event.turnId);
      await this.#host.retireSharedQuestions(thread, event.turnId, true, true);
    }
    if (
      event.type === "interaction.closed" &&
      projection.projector.completed &&
      !projection.projector.hasOpenDetachedItems &&
      event.turnId !== thread.projectedTerminalTurnId
    ) {
      thread.projectedTurns.delete(event.turnId);
    }
    for (const message of result.messages) {
      const params = message.params;
      if (
        message.method === "turn/plan/updated" &&
        typeof params === "object" &&
        params !== null &&
        !Array.isArray(params)
      ) {
        thread.livePlan = params;
      }
      await this.#host.writeJson(message);
    }
    if (
      event.type === "item.completed" &&
      !ephemeralTurn &&
      !projection.projector.completed &&
      event.snapshot.outcome.status === "succeeded" &&
      event.snapshot.item.type === "agentMessage" &&
      event.snapshot.item.phase === "final_answer" &&
      event.snapshot.item.text.trim()
    ) {
      const wireTurn = projection.projector.snapshotTurn();
      const wireItems = Array.isArray(wireTurn.items) ? (wireTurn.items as JsonObject[]) : [];
      const itemId = result.settledWireItemId ?? event.snapshot.item.itemId;
      const projectedItem = wireItems.find(
        (item) =>
          item.id === itemId && item.type === "agentMessage" && typeof item.text === "string",
      );
      const text =
        typeof projectedItem?.text === "string" && projectedItem.text.trim()
          ? projectedItem.text
          : event.snapshot.item.text;
      this.#host.onFinalAgentMessage?.(thread, event.turnId, itemId, text, wireItems);
    }
    if (event.type === "turn.completed") {
      const turn = completedTurnSnapshot ?? thread.turns.at(-1);
      if (turn?.id === event.turnId) this.#host.onTurnCompleted?.(thread, turn);
      await this.#host.setThreadStatus(
        thread,
        externalThreadActive(thread, this.#host.hasRunningSubagents(thread.id))
          ? { type: "active", activeFlags: [] }
          : { type: "idle" },
      );
      const steering = this.#host.steering.terminal(thread.id, event.turnId, event.outcome);
      const status = event.outcome.status;
      if (!steering) {
        if (status === "succeeded") void this.#host.startNextQueuedExternalTurn(thread);
        else {
          const reason = status === "cancelled" ? "interrupted" : "failed";
          if (this.#host.queue.pause(thread.id, reason))
            await this.#host.publishExternalQueue(thread.id);
        }
      } else if (
        status === "failed" ||
        (status === "cancelled" && this.#host.steering.wasInterrupted(thread.id, event.turnId))
      ) {
        // The replacement never started, so steering released nothing. Keep the original queue
        // paused instead of letting a later append auto-start its head. A cancelled Turn that the
        // steer itself stopped is expected: its replacement runs, and the queue advances after it.
        const reason = status === "cancelled" ? "interrupted" : "failed";
        if (this.#host.queue.pause(thread.id, reason))
          await this.#host.publishExternalQueue(thread.id);
      }
    } else if (
      event.type === "item.completed" &&
      projection.projector.completed &&
      !thread.activeTurnId &&
      !externalThreadActive(thread, this.#host.hasRunningSubagents(thread.id)) &&
      isJsonObject(thread.thread.status) &&
      thread.thread.status.type === "active"
    ) {
      await this.#host.setThreadStatus(thread, { type: "idle" });
      const lastTurn = thread.turns.at(-1);
      if (thread.projectedTerminalTurnId === lastTurn?.id && lastTurn?.status === "completed") {
        void this.#host.startNextQueuedExternalTurn(thread);
      }
    }
  }

  /** Keep only Turn projections that can still receive output: the active one,
   * plus completed Turns whose detached or background Items have not settled. */
  #dropSettledTurnProjections(thread: ExternalThread, keep: HostTurnId): void {
    for (const [id, { projector }] of thread.projectedTurns) {
      if (id !== keep && projector.completed && !projector.hasOpenDetachedItems)
        thread.projectedTurns.delete(id);
    }
  }
}
