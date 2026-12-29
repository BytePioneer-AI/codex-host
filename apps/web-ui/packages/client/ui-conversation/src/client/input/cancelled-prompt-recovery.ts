/**
 * Recover cancelled prompts into the composer when an interrupted turn never
 * commits to native history and disappears on history resync.
 */
import type {
  SessionBinding,
  SessionEventLikeEntry,
} from "@deepseek-ai/dsh-api-session-controller/client";
import { isReplacementSurfaceEvent } from "@deepseek-ai/dsh-session/surface";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { BrowserElementAnnotation } from "@codexhost/shared-contracts/browser-annotation";
import type { Occurrence } from "../contract/draft-editor.ts";
import type { DraftResponseAnnotationInput } from "../contract/input.ts";

/** Maximum recent browser-originated submissions kept globally for lossless cancel restore. */
const MAX_REMEMBERED_SUBMISSIONS = 64;

/** Maximum recent browser-originated submissions kept per session before evicting older ones. */
const MAX_REMEMBERED_PER_SESSION = 4;

/** Maximum recently failed submission ids tracked so failed-send restore is never duplicated. */
const MAX_FAILED_SUBMISSION_IDS = 16;

/** Default grace window after an accepted cancel settles idle to catch a trailing history rebuild. */
export const DEFAULT_CANCEL_SETTLE_GRACE_MS = 5_000;

/** Lossless composer payload captured at submit time before reference/annotation serialization. */
export interface RecoverableComposerSubmission {
  readonly draft: string;
  readonly occurrences: readonly Occurrence[];
  readonly responseAnnotations: readonly DraftResponseAnnotationInput[];
  readonly browserAnnotations?: readonly BrowserElementAnnotation[];
  readonly externalBlocks?: readonly string[] | undefined;
  readonly localFiles: readonly File[];
}

/** Normalized human user message observed in a session event window or pending echo. */
export interface HistoryUserMessage {
  readonly text: string;
  readonly attachmentCount: number;
  readonly rpcId?: string;
}

/** Structural summary of one turn in a session event window, stable across history rebuilds. */
export interface HistoryTurn {
  readonly userMessages: readonly HistoryUserMessage[];
  readonly ended: boolean;
}

/** Outcome of comparing history before a cancel against a post-cancel replace window. */
export type CancelReconciliationVerdict =
  | { readonly kind: "still-running" }
  | { readonly kind: "kept" }
  | { readonly kind: "dropped"; readonly messages: readonly HistoryUserMessage[] };

/** One vanished prompt ready to be applied back into a SessionInputShell. */
export type RestoredCancelledPrompt =
  | {
      readonly kind: "lossless";
      readonly submission: RecoverableComposerSubmission;
    }
  | {
      readonly kind: "fallback";
      readonly text: string;
      readonly rpcId?: string;
    };

/** Handle returned when arming a cancel watch prior to `session.cancel()`. */
export interface CancelWatchHandle {
  confirmAccepted(): void;
  abort(): void;
}

const NOOP_CANCEL_WATCH: CancelWatchHandle = {
  confirmAccepted() {},
  abort() {},
};

function normalizeText(text: string): string {
  return text.replace(/\r\n?/gu, "\n").trim();
}

function sameUserMessage(left: HistoryUserMessage, right: HistoryUserMessage): boolean {
  const leftText = normalizeText(left.text);
  const rightText = normalizeText(right.text);
  if (leftText !== "" || rightText !== "") return leftText === rightText;
  return left.attachmentCount === right.attachmentCount;
}

function sameTurn(left: HistoryTurn, right: HistoryTurn): boolean {
  if (left.userMessages.length !== right.userMessages.length) return false;
  for (let i = 0; i < left.userMessages.length; i += 1) {
    if (!sameUserMessage(left.userMessages[i]!, right.userMessages[i]!)) return false;
  }
  return true;
}

function turnsMatch(left: readonly HistoryTurn[], right: readonly HistoryTurn[]): boolean {
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i += 1) {
    if (!sameTurn(left[i]!, right[i]!)) return false;
  }
  return true;
}

function matchedUserPrefixLength(afterTail: HistoryTurn, cancelledTurn: HistoryTurn): number {
  const limit = Math.min(afterTail.userMessages.length, cancelledTurn.userMessages.length);
  let matched = 0;
  while (
    matched < limit &&
    sameUserMessage(afterTail.userMessages[matched]!, cancelledTurn.userMessages[matched]!)
  ) {
    matched += 1;
  }
  return matched;
}

/** Extract stable turn summaries from a session event window for post-cancel comparison. */
export function extractHistoryTurns(
  entries: readonly SessionEventLikeEntry[],
): readonly HistoryTurn[] {
  interface MutableTurn {
    userMessages: HistoryUserMessage[];
    ended: boolean;
  }

  const turns: MutableTurn[] = [];
  const ensureCurrent = (): MutableTurn => {
    let current = turns.at(-1);
    if (current === undefined) {
      current = { userMessages: [], ended: false };
      turns.push(current);
    }
    return current;
  };

  for (const entry of entries) {
    if (entry.type !== "event") continue;
    const event = entry.event;
    if (event.type === "turn/start") {
      turns.push({ userMessages: [], ended: false });
      continue;
    }
    if (event.type === "turn/end") {
      const current = turns.at(-1);
      if (current !== undefined) current.ended = true;
      continue;
    }
    if (event.type === "user/message") {
      if (isReplacementSurfaceEvent(event) || event.data.source.kind !== "user") continue;
      const text = event.data.content
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("");
      const attachmentCount = event.data.content.filter((block) => block.type !== "text").length;
      const rpcId =
        "rpcId" in event.data.source && typeof event.data.source.rpcId === "string"
          ? event.data.source.rpcId
          : undefined;
      ensureCurrent().userMessages.push({
        text,
        attachmentCount,
        ...(rpcId === undefined ? {} : { rpcId }),
      });
    }
  }

  return turns;
}

/**
 * Determine whether a post-cancel replace window dropped the cancelled turn
 * (or steered suffix) compared to the window captured right before cancel.
 */
export function reconcileCancelledHistory(input: {
  readonly beforeTurns: readonly HistoryTurn[];
  readonly beforePendingTranscript: readonly HistoryUserMessage[];
  readonly afterTurns: readonly HistoryTurn[];
  readonly afterHasMore: boolean;
  readonly afterRunning: boolean;
}): CancelReconciliationVerdict {
  const { beforeTurns, beforePendingTranscript, afterTurns, afterHasMore, afterRunning } = input;
  const afterRpcIds = new Set<string>();
  for (const turn of afterTurns) {
    for (const msg of turn.userMessages) {
      if (msg.rpcId !== undefined) afterRpcIds.add(msg.rpcId);
    }
  }

  const tailTurn = beforeTurns.at(-1);
  const activeTurnCandidate =
    tailTurn !== undefined && !tailTurn.ended && tailTurn.userMessages.length > 0
      ? tailTurn
      : undefined;

  if (activeTurnCandidate === undefined) {
    if (beforePendingTranscript.length === 0) return { kind: "kept" };
    if (afterRunning) return { kind: "still-running" };
    const unresolved = beforePendingTranscript.filter(
      (msg) => msg.rpcId === undefined || !afterRpcIds.has(msg.rpcId),
    );
    if (unresolved.length === 0) return { kind: "kept" };
    if (afterTurns.length === 0) return { kind: "dropped", messages: unresolved };
    const overlap = Math.min(afterTurns.length, beforeTurns.length);
    const sameAsBefore =
      (!afterHasMore &&
        afterTurns.length === beforeTurns.length &&
        turnsMatch(afterTurns, beforeTurns)) ||
      (afterHasMore &&
        overlap > 0 &&
        turnsMatch(afterTurns.slice(-overlap), beforeTurns.slice(-overlap)));
    return sameAsBefore ? { kind: "dropped", messages: unresolved } : { kind: "kept" };
  }

  const extraPending = beforePendingTranscript.filter(
    (msg) =>
      msg.rpcId === undefined ||
      !activeTurnCandidate.userMessages.some((existing) => existing.rpcId === msg.rpcId),
  );
  const cancelledMessages: readonly HistoryUserMessage[] = [
    ...activeTurnCandidate.userMessages,
    ...extraPending,
  ];
  const cancelledTurn: HistoryTurn = {
    ...activeTurnCandidate,
    userMessages: cancelledMessages,
  };
  const beforePrefix = beforeTurns.slice(0, -1);

  if (afterTurns.length === 0) {
    return afterRunning
      ? { kind: "still-running" }
      : { kind: "dropped", messages: cancelledMessages };
  }

  const afterTail = afterTurns.at(-1)!;
  const afterPrefix = afterTurns.slice(0, -1);

  const allRpcIdsPresent =
    cancelledMessages.length > 0 &&
    cancelledMessages.every((msg) => msg.rpcId !== undefined && afterRpcIds.has(msg.rpcId));
  if (allRpcIdsPresent) {
    return !afterTail.ended || afterRunning ? { kind: "still-running" } : { kind: "kept" };
  }

  const prefixOverlapForStayed = Math.min(afterPrefix.length, beforePrefix.length);
  const stayedPrefixMatches = !afterHasMore
    ? afterPrefix.length === beforePrefix.length && turnsMatch(afterPrefix, beforePrefix)
    : prefixOverlapForStayed === 0
      ? afterPrefix.length === 0
      : turnsMatch(
          afterPrefix.slice(-prefixOverlapForStayed),
          beforePrefix.slice(-prefixOverlapForStayed),
        );

  const matchedTailUsers = matchedUserPrefixLength(afterTail, cancelledTurn);
  const matchesStayed =
    stayedPrefixMatches &&
    afterTail.userMessages.length >= cancelledMessages.length &&
    matchedTailUsers === cancelledMessages.length;

  const vanishedOverlap = Math.min(afterTurns.length, beforePrefix.length);
  const matchesVanished = !afterHasMore
    ? afterTurns.length === beforePrefix.length && turnsMatch(afterTurns, beforePrefix)
    : vanishedOverlap > 0 &&
      turnsMatch(afterTurns.slice(-vanishedOverlap), beforePrefix.slice(-vanishedOverlap));

  if (matchesStayed && !matchesVanished) {
    return !afterTail.ended || afterRunning ? { kind: "still-running" } : { kind: "kept" };
  }
  if (matchesVanished && !matchesStayed) {
    return afterRunning
      ? { kind: "still-running" }
      : { kind: "dropped", messages: cancelledMessages };
  }
  if (
    !matchesStayed &&
    !matchesVanished &&
    stayedPrefixMatches &&
    matchedTailUsers > 0 &&
    matchedTailUsers < cancelledMessages.length &&
    afterTail.userMessages.length === matchedTailUsers
  ) {
    return !afterTail.ended || afterRunning
      ? { kind: "still-running" }
      : { kind: "dropped", messages: cancelledMessages.slice(matchedTailUsers) };
  }
  // Ambiguous or unrelated rewrite (for example edit-and-rerun rollback): fail safe without duplicating.
  return { kind: "kept" };
}

interface RememberedSubmission {
  readonly sessionId: SessionId;
  readonly submission: RecoverableComposerSubmission;
}

interface ActiveCancelWatch {
  readonly binding: SessionBinding;
  readonly beforeTurns: readonly HistoryTurn[];
  readonly beforePendingTranscript: readonly HistoryUserMessage[];
  readonly restore: (messages: readonly RestoredCancelledPrompt[]) => void;
  sawActiveTurnStart: boolean;
  pendingDropped: readonly HistoryUserMessage[] | undefined;
  inFlightCancels: number;
  cancelAccepted: boolean;
  disposed: boolean;
  expiryTimer: ReturnType<typeof setTimeout> | undefined;
  unsubEvents: () => void;
  unsubSession: () => void;
  readonly scheduleExpiryIfIdle: () => void;
}

/**
 * Coordinates per-submission lossless snapshots (surviving draft -> canonical
 * handoffs by `requestId`) with per-session cancel watches.
 */
export class CancelledPromptRecovery {
  private readonly submissions = new Map<string, RememberedSubmission>();
  private readonly failedIds = new Set<string>();
  private readonly watches = new Map<SessionId, ActiveCancelWatch>();
  private readonly settleGraceMs: number;

  constructor(options?: { readonly settleGraceMs?: number }) {
    this.settleGraceMs = options?.settleGraceMs ?? DEFAULT_CANCEL_SETTLE_GRACE_MS;
  }

  /** Remember a submitted draft snapshot under its minted prompt `requestId`. */
  remember(
    sessionId: SessionId,
    requestId: string,
    submission: RecoverableComposerSubmission,
  ): void {
    this.failedIds.delete(requestId);
    this.submissions.delete(requestId);
    this.submissions.set(requestId, { sessionId, submission });
    this.trimSubmissionsForSession(sessionId);
    this.trimGlobalSubmissions();
  }

  /** Consume and return a remembered lossless submission snapshot for one prompt `requestId`. */
  takeRemembered(requestId: string): RecoverableComposerSubmission | undefined {
    const entry = this.submissions.get(requestId);
    if (entry === undefined) return undefined;
    this.submissions.delete(requestId);
    return entry.submission;
  }

  /** Mark one submission as already restored by failed-send handling so cancel never duplicates it. */
  markFailed(requestId: string): void {
    this.submissions.delete(requestId);
    this.failedIds.delete(requestId);
    this.failedIds.add(requestId);
    while (this.failedIds.size > MAX_FAILED_SUBMISSION_IDS) {
      const oldest = this.failedIds.values().next().value;
      if (oldest === undefined) break;
      this.failedIds.delete(oldest);
    }
  }

  /** Forget remembered snapshots for turns that settled cleanly without cancelling. */
  observeCompletedEntries(sessionId: SessionId, entries: readonly SessionEventLikeEntry[]): void {
    if (this.watches.has(sessionId) || this.submissions.size === 0) return;
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry?.type !== "event") continue;
      if (entry.event.type === "turn/start") break;
      if (entry.event.type !== "user/message") continue;
      const source = entry.event.data.source;
      if (source.kind === "user" && "rpcId" in source && typeof source.rpcId === "string") {
        this.submissions.delete(source.rpcId);
      }
    }
  }

  /** Disarm any pending cancel watch for one session (e.g. on new send or scope teardown). */
  clearWatch(sessionId: SessionId): void {
    const existing = this.watches.get(sessionId);
    if (existing !== undefined) this.disposeWatch(sessionId, existing);
  }

  /** Release all active timers, subscriptions, and buffered file handles. */
  dispose(): void {
    for (const [sessionId, watch] of [...this.watches.entries()]) {
      this.disposeWatch(sessionId, watch);
    }
    this.submissions.clear();
    this.failedIds.clear();
  }

  /**
   * Arm a watch synchronously before `session.cancel()` runs. When a subsequent
   * history replace drops the cancelled turn, invokes `restore` once with the
   * lossless draft snapshot (or raw event fallback after reload).
   *
   * Repeated Stop clicks on the same retained binding reuse the active watch so
   * the initial pre-cancel baseline and any pending drop are preserved.
   */
  beginCancel(
    binding: SessionBinding,
    restore: (messages: readonly RestoredCancelledPrompt[]) => void,
  ): CancelWatchHandle {
    const sessionId = binding.sessionId;
    const existing = this.watches.get(sessionId);
    if (existing !== undefined && !existing.disposed) {
      if (existing.binding === binding) {
        existing.inFlightCancels += 1;
        return this.createWatchHandle(sessionId, existing);
      }
      this.disposeWatch(sessionId, existing);
    }

    const beforeEventSnap = binding.eventSource.getSnapshot();
    const beforeTurns = extractHistoryTurns(beforeEventSnap.entries);
    const beforeSessionSnap = binding.session.getSnapshot();
    const beforePendingTranscript: HistoryUserMessage[] = [];
    for (const pending of beforeSessionSnap.pendingSubmissions) {
      if (pending.placement === "queued") continue;
      if (this.failedIds.has(pending.requestId)) continue;
      beforePendingTranscript.push({
        text: pending.text,
        attachmentCount: pending.attachments.length,
        rpcId: pending.requestId,
      });
    }

    const tailTurn = beforeTurns.at(-1);
    const hasActiveUserTurn =
      tailTurn !== undefined && !tailTurn.ended && tailTurn.userMessages.length > 0;
    if (!hasActiveUserTurn && beforePendingTranscript.length === 0) {
      return NOOP_CANCEL_WATCH;
    }

    const scheduleExpiryIfIdle = (): void => {
      if (watch.disposed || !watch.cancelAccepted || watch.expiryTimer !== undefined) return;
      const snap = binding.session.getSnapshot();
      if (snap.removed) {
        this.disposeWatch(sessionId, watch);
        return;
      }
      if (snap.running) return;
      watch.expiryTimer = setTimeout(() => {
        if (watch.disposed) return;
        this.forgetWatchSubmissions(watch);
        this.disposeWatch(sessionId, watch);
      }, this.settleGraceMs);
    };

    const watch: ActiveCancelWatch = {
      binding,
      beforeTurns,
      beforePendingTranscript,
      restore,
      sawActiveTurnStart: hasActiveUserTurn,
      pendingDropped: undefined,
      inFlightCancels: 1,
      cancelAccepted: false,
      disposed: false,
      expiryTimer: undefined,
      unsubEvents: () => {},
      unsubSession: () => {},
      scheduleExpiryIfIdle,
    };

    const finishDropped = (messages: readonly HistoryUserMessage[]): void => {
      this.disposeWatch(sessionId, watch);
      const restored = this.buildRestoredPrompts(messages);
      if (restored.length > 0) watch.restore(restored);
    };

    const onEvents = (): void => {
      if (watch.disposed) return;
      const snap = binding.eventSource.getSnapshot();
      if (snap.change.kind === "append") {
        let sawTurnEnd = false;
        for (const entry of snap.change.entries) {
          if (entry.type !== "event") continue;
          if (entry.event.type === "turn/start") {
            if (watch.sawActiveTurnStart) {
              this.disposeWatch(sessionId, watch);
              return;
            }
            watch.sawActiveTurnStart = true;
            continue;
          }
          if (
            entry.event.type === "user/message" &&
            !isReplacementSurfaceEvent(entry.event) &&
            entry.event.data.source.kind === "user"
          ) {
            watch.pendingDropped = undefined;
            continue;
          }
          if (entry.event.type === "turn/end") {
            sawTurnEnd = true;
          }
        }
        if (sawTurnEnd) scheduleExpiryIfIdle();
        return;
      }
      if (snap.change.kind !== "replace") return;
      watch.pendingDropped = undefined;
      const afterTurns = extractHistoryTurns(snap.entries);
      const afterRunning = binding.session.getSnapshot().running;
      const verdict = reconcileCancelledHistory({
        beforeTurns: watch.beforeTurns,
        beforePendingTranscript: watch.beforePendingTranscript,
        afterTurns,
        afterHasMore: snap.hasMore,
        afterRunning,
      });
      if (verdict.kind === "still-running") {
        // Handle replace arriving ahead of the separate session status idle update.
        if (afterRunning) {
          const idleVerdict = reconcileCancelledHistory({
            beforeTurns: watch.beforeTurns,
            beforePendingTranscript: watch.beforePendingTranscript,
            afterTurns,
            afterHasMore: snap.hasMore,
            afterRunning: false,
          });
          if (idleVerdict.kind === "dropped") {
            watch.pendingDropped = idleVerdict.messages;
          }
        }
        return;
      }
      if (verdict.kind === "kept") {
        this.forgetWatchSubmissions(watch);
        this.disposeWatch(sessionId, watch);
        return;
      }
      finishDropped(verdict.messages);
    };

    const onSession = (): void => {
      if (watch.disposed) return;
      const snap = binding.session.getSnapshot();
      if (snap.removed) {
        this.disposeWatch(sessionId, watch);
        return;
      }
      if (!snap.running && watch.pendingDropped !== undefined) {
        const dropped = watch.pendingDropped;
        watch.pendingDropped = undefined;
        finishDropped(dropped);
        return;
      }
      scheduleExpiryIfIdle();
    };

    watch.unsubEvents = binding.eventSource.subscribe(onEvents);
    watch.unsubSession = binding.session.subscribe(onSession);
    this.watches.set(sessionId, watch);

    return this.createWatchHandle(sessionId, watch);
  }

  private createWatchHandle(sessionId: SessionId, watch: ActiveCancelWatch): CancelWatchHandle {
    let settled = false;
    return {
      confirmAccepted: () => {
        if (settled || watch.disposed) return;
        settled = true;
        watch.inFlightCancels = Math.max(0, watch.inFlightCancels - 1);
        watch.cancelAccepted = true;
        watch.scheduleExpiryIfIdle();
      },
      abort: () => {
        if (settled || watch.disposed) return;
        settled = true;
        watch.inFlightCancels = Math.max(0, watch.inFlightCancels - 1);
        if (!watch.cancelAccepted && watch.inFlightCancels === 0) {
          this.disposeWatch(sessionId, watch);
        }
      },
    };
  }

  private collectWatchedRequestIds(): Set<string> {
    const watched = new Set<string>();
    for (const watch of this.watches.values()) {
      const tail = watch.beforeTurns.at(-1);
      if (tail !== undefined) {
        for (const msg of tail.userMessages) {
          if (msg.rpcId !== undefined) watched.add(msg.rpcId);
        }
      }
      for (const msg of watch.beforePendingTranscript) {
        if (msg.rpcId !== undefined) watched.add(msg.rpcId);
      }
    }
    return watched;
  }

  private trimSubmissionsForSession(sessionId: SessionId): void {
    const keys: string[] = [];
    for (const [requestId, entry] of this.submissions) {
      if (entry.sessionId === sessionId) keys.push(requestId);
    }
    if (keys.length <= MAX_REMEMBERED_PER_SESSION) return;
    const watched = this.collectWatchedRequestIds();
    let overflow = keys.length - MAX_REMEMBERED_PER_SESSION;
    for (const requestId of keys) {
      if (overflow <= 0) break;
      if (watched.has(requestId)) continue;
      this.submissions.delete(requestId);
      overflow -= 1;
    }
    for (const requestId of keys) {
      if (overflow <= 0) break;
      if (!this.submissions.delete(requestId)) continue;
      overflow -= 1;
    }
  }

  private trimGlobalSubmissions(): void {
    if (this.submissions.size <= MAX_REMEMBERED_SUBMISSIONS) return;
    const watched = this.collectWatchedRequestIds();
    while (this.submissions.size > MAX_REMEMBERED_SUBMISSIONS) {
      const counts = new Map<SessionId, number>();
      for (const entry of this.submissions.values()) {
        counts.set(entry.sessionId, (counts.get(entry.sessionId) ?? 0) + 1);
      }
      let evictKey: string | undefined;
      // Prefer evicting an older redundant entry from a session that still keeps a newer one.
      for (const [requestId, entry] of this.submissions) {
        if (!watched.has(requestId) && (counts.get(entry.sessionId) ?? 0) > 1) {
          evictKey = requestId;
          break;
        }
      }
      if (evictKey === undefined) {
        for (const requestId of this.submissions.keys()) {
          if (!watched.has(requestId)) {
            evictKey = requestId;
            break;
          }
        }
      }
      evictKey ??= this.submissions.keys().next().value;
      if (evictKey === undefined) break;
      this.submissions.delete(evictKey);
    }
  }

  private buildRestoredPrompts(
    messages: readonly HistoryUserMessage[],
  ): readonly RestoredCancelledPrompt[] {
    const restored: RestoredCancelledPrompt[] = [];
    for (const msg of messages) {
      if (msg.rpcId !== undefined && this.failedIds.has(msg.rpcId)) continue;
      const lossless = msg.rpcId === undefined ? undefined : this.consume(msg.rpcId);
      if (lossless !== undefined) {
        restored.push({ kind: "lossless", submission: lossless });
        continue;
      }
      if (msg.text.trim() !== "") {
        restored.push({
          kind: "fallback",
          text: msg.text,
          ...(msg.rpcId === undefined ? {} : { rpcId: msg.rpcId }),
        });
      }
    }
    return restored;
  }

  private consume(requestId: string): RecoverableComposerSubmission | undefined {
    const record = this.submissions.get(requestId);
    if (record !== undefined) this.submissions.delete(requestId);
    return record?.submission;
  }

  private forgetWatchSubmissions(watch: ActiveCancelWatch): void {
    const tail = watch.beforeTurns.at(-1);
    if (tail !== undefined) {
      for (const msg of tail.userMessages) {
        if (msg.rpcId !== undefined) this.submissions.delete(msg.rpcId);
      }
    }
    for (const msg of watch.beforePendingTranscript) {
      if (msg.rpcId !== undefined) this.submissions.delete(msg.rpcId);
    }
  }

  private disposeWatch(sessionId: SessionId, watch: ActiveCancelWatch): void {
    if (watch.disposed) return;
    watch.disposed = true;
    if (watch.expiryTimer !== undefined) {
      clearTimeout(watch.expiryTimer);
      watch.expiryTimer = undefined;
    }
    watch.unsubEvents();
    watch.unsubSession();
    if (this.watches.get(sessionId) === watch) this.watches.delete(sessionId);
  }
}
