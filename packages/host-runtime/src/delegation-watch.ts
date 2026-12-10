import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";

import { formatThreadWatchNotice } from "@codexhost/shared-contracts";

import {
  AUTOMATIC_THREAD_DELIVERY,
  DEFAULT_WATCH_TIMEOUT_MS,
  DelegationControlError,
  type DelegationControlApi,
  type DelegationThreadSnapshot,
  type ThreadCancelResult,
  type ThreadSendMailboxResult,
  type ThreadSendResult,
  type ThreadUnwatchInput,
  type ThreadUnwatchResult,
  type ThreadWatchInput,
  type ThreadWatchListResult,
  type ThreadWatchOutcome,
  type ThreadWatchResult,
} from "./delegation-types.js";
import {
  activeWatchSubscriber,
  type DelegationWatchStore,
  type PersistedWatch,
} from "./delegation-watch-store.js";
import { threadWatchLabel } from "./delegation-title.js";
import type { NewClientEvent } from "./external-client-events.js";
import { isPeerOrigin, originClientName } from "./external-client-origin.js";
import { isValidClientName } from "./external-clients.js";
import { raceWithAbort, remoteThreadLink } from "./remote-peer-delegation.js";

import {
  WatchRebindConflict,
  type WatchRebindIntent,
  type WatchRebindItem,
  type WatchRebindParticipant,
} from "./watch-rebind.js";

/** Where notifications for an external client go instead of a new Turn. */
export interface ClientEventSink {
  append(client: string, events: readonly NewClientEvent[]): Promise<unknown>;
}

export type RemoteWatchReadFn = (
  hostId: string,
  threadId: string,
  options: { timeoutMs: number; signal: AbortSignal },
) => Promise<DelegationThreadSnapshot>;

export { DEFAULT_WATCH_TIMEOUT_MS };
/** Maximum pending mailbox messages kept for one recipient Thread. */
export const MAX_MAILBOX_MESSAGES_PER_THREAD = 50;
/** Maximum total UTF-8 bytes of pending mailbox messages kept for one recipient Thread. */
export const MAX_MAILBOX_BYTES_PER_THREAD = 256 * 1024;
const DEFAULT_POLL_INTERVAL_MS = 2_000;
/** Fallback poll interval for remote Peer watches when real-time nudges are missed. */
const DEFAULT_REMOTE_POLL_INTERVAL_MS = 12_000;
/** Per-read timeout for remote Peer watch observations so slow Peers never stall local work. */
const DEFAULT_REMOTE_READ_TIMEOUT_MS = 8_000;
/** Maximum concurrent in-flight remote observations across Peers. */
const MAX_CONCURRENT_REMOTE_READS = 8;
/** How long a fired notification may wait for a busy or unreachable subscriber. */
const DELIVERY_WINDOW_MS = 6 * 60 * 60_000;
const MAX_UNDELIVERABLE_ENTRIES = 50;
/** Reads failing for this long are reported instead of waiting for the timeout. */
const UNREADABLE_GRACE_MS = 60_000;
const REMOTE_UNREADABLE_GRACE_MS = 90_000;
/** After a restart, how long restored watches wait for their Host sessions to register again. */
const DEFAULT_RESTORE_GRACE_MS = 5 * 60_000;
const MAILBOX_HEADER =
  "[codexhost mailbox] Messages sent to you while you were busy, oldest first:";

interface Watch extends PersistedWatch {
  /** Delivery is held until the handoff releases its snapshot. */
  rebindHolds?: Set<string>;
  adopted?: boolean;
  restoring?: boolean;
  sendStarted?: boolean;
  /** A failed receipt checkpoint is retried while the mail waits for release. */
  receiptWritePending?: boolean;
  /** Invalidates reads that overlapped an internal stop-and-resend operation. */
  observationGeneration?: number;
  unreadableSince?: number;
  lastReadError?: string;
  /** Restored watch: read failures mean the owning session is not back yet. */
  observeGraceUntil?: number;
  /** Restored watch: deliver only once the notified Thread is readable again. */
  deliverGraceUntil?: number;
  /** Restored while watching: the Turn that was running may have been cut off by the restart. */
  crossedRestart?: boolean;
  /** Remote watch: earliest epoch ms for the next fallback observation unless nudged. */
  nextObserveAt?: number;
  /** Remote watch: incremented on every matching nudge to catch nudges arriving during an in-flight read. */
  nudgeEpoch?: number;
  /** Mailbox message: the sender's title, read when the message was kept; lost on a restart. */
  senderTitle?: string;
}

function normalizeHostId(hostId: string | undefined): string | undefined {
  return hostId && hostId !== "local" ? hostId : undefined;
}

function targetKey(hostId: string | undefined, threadId: string): string {
  const normalized = normalizeHostId(hostId);
  return normalized ? JSON.stringify([normalized, threadId]) : threadId;
}

function persisted(watch: Watch): PersistedWatch {
  const {
    id,
    hostId,
    threadId,
    notifyThreadId,
    state,
    outcome,
    turnId,
    interactionId,
    reason,
    registeredAt,
    timeoutMs,
    deadline,
    deliveryDeadline,
    delivering,
    mailDelivered,
    restartNote,
    title,
    harnessId,
    refs,
    message,
    from,
    watchAfterDelivery,
  } = watch;
  return {
    id,
    ...(hostId ? { hostId } : {}),
    threadId,
    notifyThreadId,
    state,
    registeredAt,
    timeoutMs,
    deadline,
    ...(outcome ? { outcome } : {}),
    ...(turnId ? { turnId } : {}),
    ...(interactionId ? { interactionId } : {}),
    ...(reason ? { reason } : {}),
    ...(deliveryDeadline !== undefined ? { deliveryDeadline } : {}),
    ...(delivering ? { delivering } : {}),
    ...(mailDelivered ? { mailDelivered } : {}),
    ...(restartNote ? { restartNote } : {}),
    ...(title ? { title } : {}),
    ...(harnessId ? { harnessId } : {}),
    ...(refs?.length ? { refs } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(from ? { from } : {}),
    ...(watchAfterDelivery ? { watchAfterDelivery: { ...watchAfterDelivery } } : {}),
  };
}

function terminal(status: DelegationThreadSnapshot["status"]): boolean {
  return status === "completed" || status === "failed" || status === "interrupted";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  return error instanceof DelegationControlError ? error.code : undefined;
}

/**
 * A failed send is retried only when the call chain proves no Turn started.
 * - permanent: the notified Thread is missing or read-only; retrying cannot help.
 * - rejected: THREAD_BUSY is decided before any start, and `notStarted` marks a
 *   start the target explicitly refused, so a retry cannot duplicate it.
 * - unknown: anything else. A structured error is not proof: an adapter may
 *   report a timed-out start whose native Turn was accepted, so a retry could
 *   deliver the notification twice.
 */
function deliveryFailure(error: unknown): "permanent" | "rejected" | "unknown" {
  if (!(error instanceof DelegationControlError)) return "unknown";
  if (error.code === "THREAD_NOT_FOUND" || error.details?.readOnly === true) return "permanent";
  if (error.code === "THREAD_BUSY" || error.details?.notStarted === true) return "rejected";
  return "unknown";
}

function threadLink(threadId: string): string {
  return `codex://threads/${threadId}`;
}

function duration(milliseconds: number): string {
  return milliseconds < 60_000
    ? `${Math.round(milliseconds / 1_000)} s`
    : `${Math.round(milliseconds / 60_000)} min`;
}

function noticeNote(watch: Watch, graceMs: { local: number; remote: number }): string | undefined {
  switch (watch.outcome) {
    case "needsInput": {
      // The request ID lets the receiver answer without guessing which Question fired.
      const request = watch.interactionId
        ? `, request ${watch.interactionId}${watch.turnId ? `, Turn ${watch.turnId}` : ""}`
        : "";
      const ref = watch.hostId ? remoteThreadLink(watch.threadId, watch.hostId) : watch.threadId;
      const answerTarget = watch.hostId ? ref : "<thread>";
      return `Waiting for an answer${request}. Read the current Question with 'codexhost thread read ${ref}' and answer it with 'codexhost thread answer ${answerTarget} --interaction <id> --answers-file <file>'.`;
    }
    case "timedOut":
      return `Not stopped after ${duration(watch.timeoutMs)}; run 'codexhost thread watch' again to keep waiting.`;
    case "unreadable": {
      const effectiveGraceMs = watch.hostId ? graceMs.remote : graceMs.local;
      return `Could not be read for ${Math.round(effectiveGraceMs / 1_000)} s, so its state is unknown (${watch.lastReadError ?? "unknown error"}).`;
    }
    case "notFound":
      return "The Thread no longer exists.";
    case "interrupted":
      return watch.restartNote;
    default:
      return undefined;
  }
}

/** How a mailbox sender is named in the delivered Turn. */
function senderLabel({ from, senderTitle }: Watch): string {
  if (!from) return "an unidentified sender";
  const client = originClientName(from);
  if (client !== undefined) return `client ${client}`;
  const label = threadWatchLabel(senderTitle, from).replace(/[[\]\n]/gu, " ");
  return `[${label}](thread://${from})`;
}

/** Mailbox messages first, oldest first, then any watch notices due at the same time. */
function deliveryText(
  pending: readonly Watch[],
  graceMs: { local: number; remote: number },
): string {
  const notices = pending.filter((watch) => watch.message === undefined);
  const messages = pending
    .filter((watch) => watch.message !== undefined)
    .sort((left, right) => Date.parse(left.registeredAt) - Date.parse(right.registeredAt));
  if (messages.length === 0) return notification(notices, graceMs);
  const now = Date.now();
  const sections = messages.map((mail) => {
    const age = duration(Math.max(0, now - Date.parse(mail.registeredAt)));
    return `--- From ${senderLabel(mail)}, sent ${age} ago ---\n${mail.message}`;
  });
  const text = [MAILBOX_HEADER, "", sections.join("\n\n")].join("\n");
  return notices.length > 0 ? `${text}\n\n${notification(notices, graceMs)}` : text;
}

function notification(
  watches: readonly Watch[],
  graceMs: { local: number; remote: number },
): string {
  return formatThreadWatchNotice(
    watches.map((watch) => {
      const note = noticeNote(watch, graceMs);
      return {
        ...(watch.hostId ? { hostId: watch.hostId } : {}),
        threadId: watch.threadId,
        label: threadWatchLabel(watch.title, watch.threadId),
        // Only pending deliveries, whose outcome has been observed, are notified.
        outcome: watch.outcome as ThreadWatchOutcome,
        ...(note ? { note } : {}),
      };
    }),
  );
}

/**
 * One-shot notifications when a watched Thread stops, built only on the public
 * `read` and `send` operations, so it is independent of Harness, Desktop and
 * delegation lineage. With a store, watches survive a Host Runtime restart: a
 * send whose outcome was not recorded before the restart is made again, so a
 * restart may repeat a notification but does not lose one.
 */
export class DelegationWatchService implements WatchRebindParticipant {
  readonly providerId = "thread-watch";
  readonly #api: Pick<DelegationControlApi, "read" | "send">;
  readonly #pollIntervalMs: number;
  readonly #remotePollIntervalMs: number;
  readonly #remoteReadTimeoutMs: number;
  readonly #unreadableGraceMs: number;
  readonly #remoteUnreadableGraceMs: number;
  readonly #readRemote: RemoteWatchReadFn | undefined;
  readonly #diagnose: (error: unknown) => void;
  readonly #store: DelegationWatchStore | undefined;
  readonly #clientEvents: ClientEventSink | undefined;
  readonly #restoreGraceMs: number;
  readonly #ready: Promise<void>;
  readonly #watches: Watch[] = [];
  readonly #rebindHolds = new Map<string, ReturnType<typeof Promise.withResolvers<void>>>();
  readonly #unknownIntents = new Set<string>();
  readonly #cancelling = new Map<string, number>();
  readonly #inFlightRemoteTargets = new Map<string, Promise<void>>();
  readonly #closeAbort = new AbortController();
  #writes: Promise<void> = Promise.resolve();
  #restoreTimer: ReturnType<typeof setTimeout> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #timerFireAt: number | undefined;
  #ticking = false;
  #nudgePending = false;
  #closed = false;
  #startup: "restoring" | "recovering" | "ready" = "restoring";

  constructor(
    api: Pick<DelegationControlApi, "read" | "send">,
    options: {
      pollIntervalMs?: number;
      remotePollIntervalMs?: number;
      remoteReadTimeoutMs?: number;
      unreadableGraceMs?: number;
      remoteUnreadableGraceMs?: number;
      readRemote?: RemoteWatchReadFn;
      diagnose?: (error: unknown) => void;
      store?: DelegationWatchStore;
      recoverRebind?: (participant: WatchRebindParticipant) => Promise<void>;
      restoreUnderLock?: (
        restore: (reserved?: ReadonlySet<string>) => Promise<void>,
      ) => Promise<void>;
      clientEvents?: ClientEventSink;
      restoreGraceMs?: number;
    } = {},
  ) {
    this.#api = api;
    this.#pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.#remotePollIntervalMs = options.remotePollIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS;
    this.#remoteReadTimeoutMs = options.remoteReadTimeoutMs ?? DEFAULT_REMOTE_READ_TIMEOUT_MS;
    this.#unreadableGraceMs = options.unreadableGraceMs ?? UNREADABLE_GRACE_MS;
    this.#remoteUnreadableGraceMs = options.remoteUnreadableGraceMs ?? REMOTE_UNREADABLE_GRACE_MS;
    this.#readRemote = options.readRemote;
    this.#diagnose = options.diagnose ?? (() => undefined);
    this.#store = options.store;
    this.#clientEvents = options.clientEvents;
    this.#restoreGraceMs = options.restoreGraceMs ?? DEFAULT_RESTORE_GRACE_MS;
    const restore = async (reserved?: ReadonlySet<string>) => {
      const records = await this.#store?.adopt(undefined, reserved);
      if (this.#closed) return;
      for (const record of records ?? []) {
        if (!this.#watches.some((watch) => watch.id === record.id)) this.#addAdopted(record);
      }
      this.#startup = "recovering";
      await options.recoverRebind?.(this);
      this.#resumeAdopted();
      await this.#writes;
    };
    const attempt = async () => {
      try {
        if (options.restoreUnderLock) await options.restoreUnderLock(restore);
        else await restore();
      } catch (error) {
        if (this.#closed) return;
        this.#diagnose(error);
        this.#restoreTimer = setTimeout(() => void attempt(), 5000);
        this.#restoreTimer.unref();
      }
      this.#startup = "ready";
      this.#schedule();
    };
    this.#ready = Promise.resolve().then(attempt);
  }

  ready(): Promise<void> {
    return this.#ready;
  }

  snapshotForSource(sourceThreadId: string, handoffId = sourceThreadId): WatchRebindItem[] {
    const items: WatchRebindItem[] = [];
    for (const watch of this.#watches) {
      if (activeWatchSubscriber(watch) !== sourceThreadId) continue;
      const mail = watch.message !== undefined;
      const inFlight = !mail && watch.sendStarted;
      if (!inFlight) this.#holdForRebind(watch, handoffId);
      items.push({
        id: watch.id,
        provider: this.providerId,
        kind: mail ? "watchAfterDelivery" : "watch",
        threadId: watch.threadId,
        ...(watch.hostId ? { hostId: watch.hostId } : {}),
        previousState: mail ? "afterDelivery" : watch.state,
        ...(watch.outcome ? { outcome: watch.outcome } : {}),
        ...(inFlight ? { inFlight: true } : {}),
      });
    }
    return items;
  }

  #holdForRebind(watch: Watch, handoffId: string) {
    if (!this.#rebindHolds.has(handoffId))
      this.#rebindHolds.set(handoffId, Promise.withResolvers<void>());
    (watch.rebindHolds ??= new Set()).add(handoffId);
  }

  #addAdopted(record: PersistedWatch) {
    const watch = { ...record, adopted: true, restoring: true };
    if (activeWatchSubscriber(watch)) {
      for (const id of this.#unknownIntents) this.#holdForRebind(watch, id);
    }
    this.#watches.push(watch);
    return watch;
  }

  protectReplay(handoffId: string, intent?: WatchRebindIntent) {
    if (intent) this.#unknownIntents.delete(handoffId);
    else this.#unknownIntents.add(handoffId);
    const ids =
      intent &&
      new Set(
        intent.items
          .filter((item) => item.provider === this.providerId && !item.inFlight)
          .map((item) => item.id),
      );
    for (const watch of this.#watches) {
      if ((ids ? ids.has(watch.id) : watch.adopted) && activeWatchSubscriber(watch))
        this.#holdForRebind(watch, handoffId);
      else watch.rebindHolds?.delete(handoffId);
    }
  }

  releaseSource(sourceThreadId: string, handoffId = sourceThreadId): void {
    this.#unknownIntents.delete(handoffId);
    const hold = this.#rebindHolds.get(handoffId);
    if (!hold) return;
    this.#rebindHolds.delete(handoffId);
    for (const watch of this.#watches) watch.rebindHolds?.delete(handoffId);
    hold.resolve();
    this.#requestImmediateTick();
  }

  async adoptForReplay(
    items: readonly WatchRebindItem[],
    intent?: Pick<WatchRebindIntent, "handoffId" | "sourceThreadId" | "targetThreadId">,
  ): Promise<WatchRebindItem[]> {
    if ((!intent && this.#startup !== "recovering") || !this.#store || this.#closed) return [];
    const missing = new Set(
      items.filter((item) => item.provider === this.providerId).map((item) => item.id),
    );
    for (const watch of this.#watches) missing.delete(watch.id);
    const awaitingOwner = new Set<string>();
    for (const id of missing) {
      // Install each claimed record before the next fallible disk operation.
      const records = await this.#store.adopt(new Set([id]));
      if (this.#closed) throw new Error("Host Runtime is closing");
      const record = records.find((record) => record.id === id);
      if (!record) {
        if (await this.#store.hasRecord?.(id)) awaitingOwner.add(id);
        continue;
      }
      const watch = this.#addAdopted(record);
      if (intent) this.#holdForRebind(watch, intent.handoffId);
      if (this.#startup === "ready") {
        this.#resumeAdopted([watch]);
        this.#schedule();
      }
    }
    if (intent?.targetThreadId) {
      const ids = new Set(items.filter((item) => !item.inFlight).map((item) => item.id));
      for (const watch of this.#watches) {
        const subscriber = activeWatchSubscriber(watch);
        if (
          ids.has(watch.id) &&
          (subscriber === intent.sourceThreadId || subscriber === intent.targetThreadId)
        )
          this.#holdForRebind(watch, intent.handoffId);
      }
    }
    return items.filter((item) => awaitingOwner.has(item.id));
  }

  async applyItem(
    item: WatchRebindItem,
    sourceThreadId: string,
    targetThreadId: string,
    _handoffId: string,
  ): Promise<"rebound" | "alreadyRebound" | "inFlight"> {
    if (item.provider !== this.providerId)
      throw new WatchRebindConflict(`Unknown watch provider: ${item.provider}`);
    if (item.inFlight) return "inFlight";
    // Startup recovery runs before scheduling. A live handoff holds the record from its snapshot.
    return this.#enqueue(async () => {
      if (this.#closed) throw new Error("Host Runtime is closing");
      const watch = this.#watches.find((record) => record.id === item.id);
      if (!watch && (await this.#store?.hasRecord?.(item.id)))
        throw new Error(`Watch ${item.id} is awaiting adoption from its owner`);
      if (
        !watch ||
        watch.threadId !== item.threadId ||
        watch.hostId !== item.hostId ||
        // A confirmed mail keeps its ID when it becomes a watch. Replay can see the receipt
        // if the snapshot overlapped the write of that watch.
        ((watch.message === undefined ? "watch" : "watchAfterDelivery") !== item.kind &&
          !(watch.mailDelivered && item.kind === "watch") &&
          !(watch.message === undefined && item.kind === "watchAfterDelivery"))
      ) {
        throw new WatchRebindConflict(`Watch ${item.id} no longer matches the handoff snapshot`);
      }
      const subscription = watch.message === undefined ? watch : watch.watchAfterDelivery;
      if (subscription?.notifyThreadId === targetThreadId) return "alreadyRebound";
      if (!subscription || activeWatchSubscriber(watch) !== sourceThreadId)
        throw new WatchRebindConflict(`Watch ${item.id} no longer notifies ${sourceThreadId}`);
      if (watch.message === undefined && watch.sendStarted) return "inFlight";
      const record = persisted(watch);
      if (record.watchAfterDelivery) {
        record.watchAfterDelivery = {
          ...record.watchAfterDelivery,
          notifyThreadId: targetThreadId,
        };
      } else {
        record.notifyThreadId = targetThreadId;
      }
      await this.#store?.save(record);
      subscription.notifyThreadId = targetThreadId;
      return "rebound";
    });
  }

  async watch(input: ThreadWatchInput): Promise<ThreadWatchResult> {
    await this.#ready;
    if (this.#closed) throw new DelegationControlError("INTERNAL_ERROR", "Host Runtime is closing");
    if (typeof input.threadId !== "string" || !input.threadId.trim())
      throw new DelegationControlError("INVALID_ARGUMENT", "Thread identifier is required");
    const hostId = normalizeHostId(input.hostId);
    // Both ends are read, so a watch is never reported for a missing end.
    await this.#checkNotified(input.threadId, input.notifyThreadId, input.timeoutMs, hostId);
    const target = await this.#readTarget(hostId, input.threadId);
    const result = {
      ...(hostId ? { hostId } : {}),
      threadId: input.threadId,
      notifyThreadId: input.notifyThreadId,
      status: target.status,
      timeoutMs: input.timeoutMs,
    };
    if (terminal(target.status)) return { ...result, state: "alreadyTerminal" };
    // A Question already waiting needs no watch: report it once, immediately,
    // instead of registering a notification the caller would get anyway.
    if (target.pendingQuestions?.length) {
      for (const watch of [...this.#watches]) {
        if (
          watch.state === "watching" &&
          watch.hostId === hostId &&
          watch.threadId === input.threadId &&
          watch.notifyThreadId === input.notifyThreadId
        )
          this.#remove(watch);
      }
      await this.#writes;
      return {
        ...result,
        state: "alreadyNeedsInput",
        pendingQuestions: target.pendingQuestions,
      };
    }
    const existing = this.#watching(input.threadId, input.notifyThreadId, hostId);
    if (existing) return { ...result, state: "watching", timeoutMs: existing.timeoutMs };
    const now = Date.now();
    await this.#add(
      {
        id: randomUUID(),
        ...(hostId ? { hostId } : {}),
        threadId: input.threadId,
        notifyThreadId: input.notifyThreadId,
        state: "watching",
        registeredAt: new Date(now).toISOString(),
        timeoutMs: input.timeoutMs,
        deadline: now + input.timeoutMs,
        ...(hostId ? { nextObserveAt: now + this.#remotePollIntervalMs, nudgeEpoch: 0 } : {}),
        ...(target.title ? { title: target.title } : {}),
      },
      "Could not persist Thread watch",
    );
    return { ...result, state: "watching" };
  }

  /**
   * `thread send --mailbox`: send now when the Thread is free and nothing is waiting for it;
   * otherwise keep the message until the Thread is free, then deliver everything waiting for it,
   * watch notifications included, as one Turn. Only THREAD_BUSY keeps a message; any other send
   * failure is returned to the sender unchanged.
   */
  async mail(input: {
    threadId: string;
    message: string;
    from?: string;
    watch?: { notifyThreadId: string; timeoutMs: number };
  }): Promise<ThreadSendResult | ThreadSendMailboxResult> {
    await this.#ready;
    if (this.#closed) throw new DelegationControlError("INTERNAL_ERROR", "Host Runtime is closing");
    const { threadId, message, from } = input;
    if (typeof message !== "string" || !message.trim())
      throw new DelegationControlError("INVALID_ARGUMENT", "Message must not be empty");
    // As with `send --watch`, a watch that cannot be registered does not hold the message back.
    let watch = input.watch;
    let refused: { state: "notRegistered"; reason: string } | undefined;
    if (watch) {
      try {
        await this.#checkNotified(threadId, watch.notifyThreadId, watch.timeoutMs);
      } catch (error) {
        refused = { state: "notRegistered", reason: errorMessage(error) };
        watch = undefined;
      }
    }
    // Messages already waiting go first, and so does an interrupt between its stop and resend.
    const waiting =
      this.#cancelling.has(threadId) ||
      this.#watches.some(
        (pending) =>
          pending.state === "pendingDelivery" &&
          !pending.mailDelivered &&
          pending.notifyThreadId === threadId,
      );
    if (!waiting) {
      try {
        const sent = await this.#api.send({ threadId, message });
        const registered = watch
          ? await this.#watchDelivered(threadId, watch).catch((error: unknown) => ({
              state: "notRegistered" as const,
              reason: errorMessage(error),
            }))
          : refused;
        return { ...sent, delivery: "started", ...(registered ? { watch: registered } : {}) };
      } catch (error) {
        if (errorCode(error) !== "THREAD_BUSY") throw error;
      }
    }
    // Rejects unknown Threads, so a message is never kept for a missing recipient.
    const recipient = await this.#api.read({ threadId, view: "result" });
    const senderTitle = await this.#senderTitle(from);
    this.#assertMailboxCapacity(threadId, message);
    const now = Date.now();
    await this.#add(
      {
        id: randomUUID(),
        threadId,
        notifyThreadId: threadId,
        state: "pendingDelivery",
        registeredAt: new Date(now).toISOString(),
        timeoutMs: DELIVERY_WINDOW_MS,
        deadline: now + DELIVERY_WINDOW_MS,
        deliveryDeadline: now + DELIVERY_WINDOW_MS,
        message,
        ...(from ? { from } : {}),
        ...(senderTitle ? { senderTitle } : {}),
        ...(watch ? { watchAfterDelivery: { ...watch } } : {}),
      },
      "Could not keep the message",
    );
    this.nudge(threadId);
    const deferred = watch ? { state: "afterDelivery" as const, ...watch } : refused;
    return {
      threadId,
      harnessId: recipient.harnessId,
      status: recipient.status,
      delivery: "mailbox",
      ...(deferred ? { watch: deferred } : {}),
      next: {
        read: `codexhost thread read ${threadId}`,
        wait: `codexhost thread wait ${threadId} --timeout-ms 30000`,
      },
    };
  }

  async watches(): Promise<ThreadWatchListResult> {
    await this.#ready;
    const watches = [...this.#watches];
    const uniqueTargets = new Map<string, { hostId: string | undefined; threadId: string }>();
    for (const watch of watches) {
      const key = targetKey(watch.hostId, watch.threadId);
      if (!uniqueTargets.has(key)) {
        uniqueTargets.set(key, { hostId: watch.hostId, threadId: watch.threadId });
      }
    }
    const snapshots = new Map<string, DelegationThreadSnapshot | undefined>();
    await Promise.all(
      [...uniqueTargets.entries()].map(async ([key, target]) => {
        try {
          snapshots.set(key, await this.#readTarget(target.hostId, target.threadId));
        } catch {
          // A missing or temporarily unreadable Thread must not hide its watch.
        }
      }),
    );
    const now = Date.now();
    return {
      watches: watches
        .filter((watch) => this.#watches.includes(watch))
        .map(
          ({
            hostId,
            threadId,
            notifyThreadId,
            state,
            outcome,
            turnId,
            interactionId,
            reason,
            registeredAt,
            title,
            message,
            from,
          }) => {
            const snapshot = snapshots.get(targetKey(hostId, threadId));
            const taskName = snapshot?.title || title;
            const registeredMs = Date.parse(registeredAt);
            return {
              ...(hostId ? { hostId } : {}),
              threadId,
              notifyThreadId,
              state,
              ...(outcome ? { outcome } : {}),
              ...(turnId ? { turnId } : {}),
              ...(interactionId ? { interactionId } : {}),
              ...(reason ? { reason } : {}),
              registeredAt,
              ...(taskName ? { taskName } : {}),
              ...(snapshot ? { threadStatus: snapshot.status } : {}),
              ...(Number.isFinite(registeredMs)
                ? { watchedForMs: Math.max(0, now - registeredMs) }
                : {}),
              ...(message !== undefined ? { message } : {}),
              ...(from ? { from } : {}),
            };
          },
        ),
    };
  }

  /**
   * Stop notifying a Thread, so one whose work was handed over is not woken by it. Mailbox
   * messages to it were sent by others and stay; a message it sent with a watch is still
   * delivered, even while it is being sent, and loses only the watch that would notify it
   * afterwards. A notification already being sent cannot be withdrawn and is reported instead.
   */
  async unwatch(input: ThreadUnwatchInput): Promise<ThreadUnwatchResult> {
    await this.#ready;
    const { notifyThreadId, threadId } = input;
    if (typeof notifyThreadId !== "string" || !notifyThreadId.trim())
      throw new DelegationControlError("INVALID_ARGUMENT", "Notified Thread is required");
    const removed: ThreadUnwatchResult["removed"] = [];
    const inFlight: ThreadUnwatchResult["inFlight"] = [];
    const candidates = new Set(this.#watches);
    for (const watch of candidates) {
      if (threadId !== undefined && watch.threadId !== threadId) continue;
      while (
        watch.rebindHolds?.size &&
        activeWatchSubscriber(watch) === notifyThreadId &&
        this.#watches.includes(watch) &&
        !this.#closed
      ) {
        await Promise.all([...watch.rebindHolds].map((id) => this.#rebindHolds.get(id)?.promise));
        for (const current of this.#watches) candidates.add(current);
      }
      if (!this.#watches.includes(watch)) continue;
      const mail = watch.message !== undefined;
      const notifies = mail
        ? watch.watchAfterDelivery?.notifyThreadId === notifyThreadId
        : watch.notifyThreadId === notifyThreadId;
      if (!notifies) continue;
      if (mail) {
        try {
          const cleared = await this.#enqueue(async () => {
            if (
              !this.#watches.includes(watch) ||
              watch.watchAfterDelivery?.notifyThreadId !== notifyThreadId
            )
              return false;
            const next = persisted(watch);
            delete next.watchAfterDelivery;
            await this.#store?.save(next);
            delete watch.watchAfterDelivery;
            return true;
          });
          if (!cleared) {
            for (const current of this.#watches) candidates.add(current);
            continue;
          }
        } catch (error) {
          throw new DelegationControlError(
            "INTERNAL_ERROR",
            `Could not update mailbox watch: ${errorMessage(error)}`,
          );
        }
        removed.push({ threadId: watch.threadId, state: "afterDelivery" });
      } else if (watch.sendStarted) {
        inFlight.push({ threadId: watch.threadId });
      } else {
        // Taken out before the write, so an observation, delivery or second unwatch meanwhile
        // skips it instead of saving or sending it again.
        const index = this.#watches.indexOf(watch);
        this.#watches.splice(index, 1);
        try {
          await this.#write((store) => store.remove(watch.id), true);
        } catch (error) {
          this.#watches.splice(Math.min(index, this.#watches.length), 0, watch);
          throw new DelegationControlError(
            "INTERNAL_ERROR",
            `Could not remove Thread watch: ${errorMessage(error)}`,
          );
        }
        removed.push({ threadId: watch.threadId, state: watch.state });
      }
    }
    return { notifyThreadId, ...(threadId !== undefined ? { threadId } : {}), removed, inFlight };
  }

  /** Hold notifications until cancellation is decided; only an accepted cancel drops watches. */
  async cancel(
    threadId: string,
    operation: () => Promise<ThreadCancelResult>,
    hostId?: string,
  ): Promise<ThreadCancelResult> {
    const normalizedHostId = normalizeHostId(hostId);
    return this.holdNotifications(
      threadId,
      async () => {
        const result = await operation();
        if (result.cancelled) {
          // Mailbox messages to the cancelled Thread were sent by others and are still delivered.
          for (const watch of [...this.#watches]) {
            if (
              watch.hostId === normalizedHostId &&
              watch.threadId === threadId &&
              watch.message === undefined
            )
              this.#remove(watch);
          }
          // Flush ordered removals before acknowledging, using the normal diagnostic-only I/O errors.
          await this.#writes;
        }
        return result;
      },
      normalizedHostId,
    );
  }

  /** Internal stop-and-resend is not a stop: keep watches and suppress transient outcomes. */
  async holdNotifications<T>(
    threadId: string,
    operation: () => Promise<T>,
    hostId?: string,
  ): Promise<T> {
    const normalizedHostId = normalizeHostId(hostId);
    const key = targetKey(normalizedHostId, threadId);
    this.#cancelling.set(key, (this.#cancelling.get(key) ?? 0) + 1);
    try {
      await this.#ready;
      for (const watch of this.#watches) {
        if (watch.hostId === normalizedHostId && watch.threadId === threadId)
          watch.observationGeneration = (watch.observationGeneration ?? 0) + 1;
      }
      return await operation();
    } finally {
      const remaining = (this.#cancelling.get(key) ?? 1) - 1;
      if (remaining > 0) this.#cancelling.set(key, remaining);
      else this.#cancelling.delete(key);
    }
  }

  /** Triggers an immediate check when a watched or notified Thread becomes idle, or a remote Peer emits an event. */
  nudge(threadId?: string, hostId?: string): void {
    if (this.#closed) return;
    const normalizedHostId = normalizeHostId(hostId);
    let relevant = false;
    if (normalizedHostId !== undefined) {
      for (const watch of this.#watches) {
        if (
          watch.state === "watching" &&
          watch.hostId === normalizedHostId &&
          (threadId === undefined || watch.threadId === threadId)
        ) {
          watch.nextObserveAt = 0;
          watch.nudgeEpoch = (watch.nudgeEpoch ?? 0) + 1;
          relevant = true;
        }
      }
    } else if (threadId === undefined) {
      for (const watch of this.#watches) {
        if (watch.state === "undeliverable") continue;
        relevant = true;
        if (watch.hostId !== undefined && watch.state === "watching") {
          watch.nextObserveAt = 0;
          watch.nudgeEpoch = (watch.nudgeEpoch ?? 0) + 1;
        }
      }
    } else {
      relevant = this.#watches.some(
        (watch) =>
          watch.state !== "undeliverable" &&
          ((watch.hostId === undefined && watch.threadId === threadId) ||
            watch.notifyThreadId === threadId),
      );
    }
    if (!relevant) return;
    this.#requestImmediateTick();
  }

  /** Stops work in this process. Stored watches stay on disk for the next Runtime. */
  close(): void {
    this.#closed = true;
    clearTimeout(this.#restoreTimer);
    this.#nudgePending = false;
    for (const hold of this.#rebindHolds.values()) hold.resolve();
    this.#rebindHolds.clear();
    this.#closeAbort.abort(new Error("Host Runtime is closing"));
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#timerFireAt = undefined;
    this.#watches.length = 0;
  }

  #resumeAdopted(records = this.#watches): void {
    if (this.#closed) return;
    const now = Date.now();
    const graceUntil = now + this.#restoreGraceMs;
    for (const watch of records) {
      if (!watch.restoring) continue;
      delete watch.restoring;
      const { delivering, state } = watch;
      if (
        watch.mailDelivered &&
        watch.watchAfterDelivery &&
        watch.watchAfterDelivery.deadline === undefined
      ) {
        watch.watchAfterDelivery.deadline = now + watch.watchAfterDelivery.timeoutMs;
        watch.receiptWritePending = true;
      }
      // The send may or may not have started a Turn before the restart; deliver again.
      delete watch.delivering;
      if (watch.state === "watching") {
        if (watch.hostId) {
          // Host A restarting does not terminate remote Peer B sessions; observe immediately
          // and report B's true state without marking it interrupted.
          watch.nextObserveAt = 0;
          watch.nudgeEpoch = 0;
        } else {
          watch.observeGraceUntil = graceUntil;
          watch.crossedRestart = true;
        }
      }
      if (
        watch.state === "pendingDelivery" &&
        !watch.mailDelivered &&
        now >= (watch.deliveryDeadline ?? 0)
      ) {
        watch.state = "undeliverable";
        watch.reason = "The delivery window ended while the Host Runtime was stopped";
      }
      if (watch.state !== "undeliverable") watch.deliverGraceUntil = graceUntil;
      if (delivering || watch.state !== state) void this.#persist(watch);
    }
    this.#trimUndeliverable();
    if (this.#watches.length > 0)
      this.#diagnose(`restored ${this.#watches.length} watch(es) after a restart`);
  }

  #requestImmediateTick(): void {
    if (this.#closed) return;
    if (this.#ticking) {
      this.#nudgePending = true;
      return;
    }
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#timerFireAt = undefined;
    }
    this.#schedule(0);
  }

  #nextScheduleDelayMs(): number | undefined {
    const now = Date.now();
    let nextDelay: number | undefined;
    const remoteCapped = this.#inFlightRemoteTargets.size >= MAX_CONCURRENT_REMOTE_READS;
    for (const watch of this.#watches) {
      if (watch.state === "undeliverable") continue;
      let candidate: number;
      if (watch.state === "pendingDelivery" || !watch.hostId) {
        candidate = this.#pollIntervalMs;
      } else {
        const key = targetKey(watch.hostId, watch.threadId);
        if (this.#cancelling.has(key)) {
          candidate = this.#pollIntervalMs;
        } else if (this.#inFlightRemoteTargets.has(key) || remoteCapped) {
          candidate = this.#remotePollIntervalMs;
        } else {
          candidate = Math.max(0, Math.min(watch.nextObserveAt ?? now, watch.deadline) - now);
        }
      }
      nextDelay = nextDelay === undefined ? candidate : Math.min(nextDelay, candidate);
    }
    return nextDelay;
  }

  #schedule(delayMs?: number): void {
    if (this.#startup !== "ready" || this.#closed) return;
    if (this.#ticking) {
      if (delayMs === 0) this.#nudgePending = true;
      return;
    }
    const resolvedDelay = delayMs ?? this.#nextScheduleDelayMs();
    if (resolvedDelay === undefined) return;
    const clamped = Math.max(0, resolvedDelay);
    const fireAt = Date.now() + clamped;
    if (this.#timer !== undefined) {
      if (this.#timerFireAt !== undefined && fireAt >= this.#timerFireAt) return;
      clearTimeout(this.#timer);
      this.#timer = undefined;
      this.#timerFireAt = undefined;
    }
    this.#timerFireAt = fireAt;
    this.#timer = setTimeout(() => {
      this.#ticking = true;
      this.#nudgePending = false;
      this.#timer = undefined;
      this.#timerFireAt = undefined;
      // A background loop must never take the Host Runtime down with it.
      void this.#tick()
        .catch((error: unknown) => this.#diagnose(error))
        .finally(() => {
          this.#ticking = false;
          const immediate = this.#nudgePending;
          this.#nudgePending = false;
          this.#schedule(immediate ? 0 : undefined);
        });
    }, clamped);
    this.#timer.unref?.();
  }

  async #tick(): Promise<void> {
    const now = Date.now();
    const dueRemoteTargets = new Map<string, { hostId: string; threadId: string }>();
    for (const watch of [...this.#watches]) {
      if (this.#closed) return;
      if (watch.restoring) continue;
      if (watch.mailDelivered) {
        if (watch.receiptWritePending) await this.#checkpointDeliveredMail(watch);
        if (!watch.receiptWritePending) await this.#finishReceipt(watch);
        continue;
      }
      if (watch.state !== "watching") continue;
      const key = targetKey(watch.hostId, watch.threadId);
      if (this.#cancelling.has(key)) continue;
      if (watch.hostId) {
        if ((watch.nextObserveAt ?? 0) <= now || now >= watch.deadline) {
          if (!dueRemoteTargets.has(key)) {
            dueRemoteTargets.set(key, { hostId: watch.hostId, threadId: watch.threadId });
          }
        }
        continue;
      }
      const generation = watch.observationGeneration;
      const observed = await this.#observeLocal(watch);
      if (
        !observed ||
        !this.#watches.includes(watch) ||
        this.#cancelling.has(key) ||
        generation !== watch.observationGeneration
      )
        continue;
      await this.#applyObservedOutcome(watch, observed);
    }
    // Launch due remote observations asynchronously so slow/offline Peers never block local watches or deliveries.
    for (const [key, target] of dueRemoteTargets) {
      if (this.#closed) return;
      this.#launchRemoteObservation(target.hostId, target.threadId, key);
    }
    const subscribers = new Set(
      this.#watches
        .filter((watch) => watch.state === "pendingDelivery")
        .map((watch) => watch.notifyThreadId),
    );
    for (const notifyThreadId of subscribers) {
      if (this.#closed) return;
      await this.#deliver(notifyThreadId);
    }
  }

  async #applyObservedOutcome(
    watch: Watch,
    observed: {
      outcome: ThreadWatchOutcome;
      turnId?: string;
      restartNote?: string;
      interactionId?: string;
    },
  ): Promise<void> {
    const { outcome, turnId, restartNote, interactionId } = observed;
    if (restartNote) watch.restartNote = restartNote;
    watch.state = "pendingDelivery";
    watch.outcome = outcome;
    if (turnId) watch.turnId = turnId;
    if (interactionId) watch.interactionId = interactionId;
    watch.deliveryDeadline = Date.now() + DELIVERY_WINDOW_MS;
    await this.#persist(watch);
  }

  #launchRemoteObservation(hostId: string, threadId: string, key: string): void {
    if (this.#inFlightRemoteTargets.has(key)) return;
    if (this.#inFlightRemoteTargets.size >= MAX_CONCURRENT_REMOTE_READS) return;
    const snapshotWatches = this.#watches
      .filter(
        (watch) =>
          watch.state === "watching" && watch.hostId === hostId && watch.threadId === threadId,
      )
      .map((watch) => ({
        watch,
        generation: watch.observationGeneration,
        nudgeEpoch: watch.nudgeEpoch ?? 0,
      }));
    if (snapshotWatches.length === 0) return;
    const readStartedAt = Date.now();
    const task = (async () => {
      let snapshot: DelegationThreadSnapshot | undefined;
      let readError: unknown;
      let hasError = false;
      try {
        snapshot = await this.#readTarget(hostId, threadId);
      } catch (error) {
        readError = error;
        hasError = true;
      }
      if (this.#closed) return;
      let transitioned = false;
      let renudged = false;
      const completedAt = Date.now();
      for (const { watch, generation, nudgeEpoch } of snapshotWatches) {
        if (
          this.#closed ||
          !this.#watches.includes(watch) ||
          watch.state !== "watching" ||
          this.#cancelling.has(key) ||
          generation !== watch.observationGeneration
        ) {
          continue;
        }
        const supersededByNudge = (watch.nudgeEpoch ?? 0) !== nudgeEpoch;
        const allowTimeout = readStartedAt >= watch.deadline && !supersededByNudge;
        const observed = hasError
          ? this.#evaluateReadError(watch, readError, { allowTimeout })
          : this.#evaluateSnapshot(watch, snapshot as DelegationThreadSnapshot, { allowTimeout });
        if (observed) {
          await this.#applyObservedOutcome(watch, observed);
          transitioned = true;
        } else if (supersededByNudge || completedAt >= watch.deadline) {
          watch.nextObserveAt = 0;
          renudged = true;
        } else {
          watch.nextObserveAt = completedAt + this.#remotePollIntervalMs;
        }
      }
      if (transitioned || renudged) {
        this.#requestImmediateTick();
      }
    })()
      .catch((error: unknown) => this.#diagnose(error))
      .finally(() => {
        this.#inFlightRemoteTargets.delete(key);
        if (this.#closed) return;
        const now = Date.now();
        const hasDueRemote = this.#watches.some((watch) => {
          if (watch.state !== "watching" || !watch.hostId) return false;
          const target = targetKey(watch.hostId, watch.threadId);
          return (
            !this.#cancelling.has(target) &&
            !this.#inFlightRemoteTargets.has(target) &&
            ((watch.nextObserveAt ?? 0) <= now || now >= watch.deadline)
          );
        });
        if (hasDueRemote) {
          this.#requestImmediateTick();
        } else {
          this.#schedule();
        }
      });
    this.#inFlightRemoteTargets.set(key, task);
  }

  async #readTarget(
    hostId: string | undefined,
    threadId: string,
  ): Promise<DelegationThreadSnapshot> {
    if (!hostId) {
      return this.#api.read({ threadId, view: "result" });
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("timeout")),
      this.#remoteReadTimeoutMs,
    );
    timer.unref?.();
    const signal = AbortSignal.any([this.#closeAbort.signal, controller.signal]);
    try {
      const readPromise = this.#readRemote
        ? this.#readRemote(hostId, threadId, { timeoutMs: this.#remoteReadTimeoutMs, signal })
        : this.#api.read({ hostId, threadId, view: "result" });
      return await raceWithAbort(readPromise, signal);
    } finally {
      clearTimeout(timer);
    }
  }

  async #observeLocal(
    watch: Watch,
  ): Promise<
    | { outcome: ThreadWatchOutcome; turnId?: string; restartNote?: string; interactionId?: string }
    | undefined
  > {
    try {
      const snapshot = await this.#api.read({ threadId: watch.threadId, view: "result" });
      return this.#evaluateSnapshot(watch, snapshot);
    } catch (error) {
      return this.#evaluateReadError(watch, error);
    }
  }

  #evaluateSnapshot(
    watch: Watch,
    snapshot: DelegationThreadSnapshot,
    options: { allowTimeout?: boolean } = {},
  ):
    | { outcome: ThreadWatchOutcome; turnId?: string; restartNote?: string; interactionId?: string }
    | undefined {
    const allowTimeout = options.allowTimeout ?? true;
    delete watch.observeGraceUntil;
    const turnId = snapshot.turn?.turnId;
    const crossedRestart = watch.crossedRestart === true && !watch.hostId;
    delete watch.crossedRestart;
    if (snapshot.title) watch.title = snapshot.title;
    watch.harnessId = snapshot.harnessId;
    if (snapshot.refs?.length) watch.refs = snapshot.refs;
    if (terminal(snapshot.status)) {
      // A restart ends the Harness processes it owned. The Turn that was running can then read
      // as completed, sometimes under a new Turn id, so a local Thread that was running before the
      // restart and is terminal on the first read after it is reported as interrupted.
      if (crossedRestart)
        return {
          outcome: "interrupted",
          ...(turnId ? { turnId } : {}),
          restartNote: `The Host Runtime restarted while this Thread was running; afterwards it read as ${snapshot.status}, so the work most likely did not finish. Read it, then continue it or start it again.`,
        };
      return {
        outcome: snapshot.status as ThreadWatchOutcome,
        ...(turnId ? { turnId } : {}),
      };
    }
    const pending = snapshot.pendingQuestions?.[0];
    if (pending) {
      // A Question outranks the deadline even when its native Turn can keep
      // working; the request names the Turn that can receive the answer.
      return {
        outcome: "needsInput",
        interactionId: pending.interactionId,
        turnId: pending.turnId,
      };
    }
    delete watch.unreadableSince;
    return allowTimeout && Date.now() >= watch.deadline ? { outcome: "timedOut" } : undefined;
  }

  #evaluateReadError(
    watch: Watch,
    error: unknown,
    options: { allowTimeout?: boolean } = {},
  ):
    | { outcome: ThreadWatchOutcome; turnId?: string; restartNote?: string; interactionId?: string }
    | undefined {
    const allowTimeout = options.allowTimeout ?? true;
    if (watch.observeGraceUntil !== undefined) {
      // Until the session that owns the Thread registers again, a failed read says nothing.
      if (Date.now() < watch.observeGraceUntil) return undefined;
      delete watch.observeGraceUntil;
    }
    if (errorCode(error) === "THREAD_NOT_FOUND") {
      // A Harness may be unable to reopen a session whose Turn the restart cut off.
      if (watch.crossedRestart && !watch.hostId)
        return {
          outcome: "interrupted",
          restartNote: `The Host Runtime restarted while this Thread was running, and the Thread could not be opened again (${error instanceof Error ? error.message : String(error)}).`,
        };
      return { outcome: "notFound" };
    }
    // Other read failures may be transient, so only a sustained failure is reported.
    watch.unreadableSince ??= Date.now();
    watch.lastReadError = error instanceof Error ? error.message : String(error);
    const graceMs = watch.hostId ? this.#remoteUnreadableGraceMs : this.#unreadableGraceMs;
    if (Date.now() - watch.unreadableSince >= graceMs) return { outcome: "unreadable" };
    return allowTimeout && Date.now() >= watch.deadline ? { outcome: "timedOut" } : undefined;
  }

  /** All notifications pending for one subscriber start a single Turn. */
  async #deliver(notifyThreadId: string): Promise<void> {
    let pending = this.#watches.filter(
      (watch) => this.#deliverable(watch) && watch.notifyThreadId === notifyThreadId,
    );
    if (pending.length === 0) return;
    const client = originClientName(notifyThreadId);
    if (client !== undefined) {
      await this.#deliverToClient(client, pending);
      return;
    }
    if (!(await this.#subscriberReady(notifyThreadId, pending))) return;
    pending = this.#expirePending(
      pending.filter(
        (watch) => watch.notifyThreadId === notifyThreadId && this.#deliverable(watch),
      ),
    );
    if (pending.length === 0) return;
    for (const watch of pending) watch.delivering = true;
    // Recorded before sending, so a restart during the send delivers again instead of losing it.
    await Promise.all(pending.map((watch) => this.#persist(watch)));
    for (const watch of pending) {
      if (watch.notifyThreadId !== notifyThreadId || !this.#deliverable(watch)) {
        delete watch.delivering;
        void this.#persist(watch);
      }
    }
    pending = this.#expirePending(
      pending.filter(
        (watch) => watch.notifyThreadId === notifyThreadId && this.#deliverable(watch),
      ),
    );
    if (pending.length === 0) return;
    try {
      for (const watch of pending) watch.sendStarted = true;
      await this.#api.send({
        [AUTOMATIC_THREAD_DELIVERY]: true,
        threadId: notifyThreadId,
        message: deliveryText(pending, {
          local: this.#unreadableGraceMs,
          remote: this.#remoteUnreadableGraceMs,
        }),
      });
    } catch (error) {
      const failure = deliveryFailure(error);
      const message = error instanceof Error ? error.message : String(error);
      for (const watch of pending) {
        delete watch.sendStarted;
        delete watch.delivering;
        // A rejected send is retried and never treated as delivered.
        if (failure !== "rejected" || Date.now() >= (watch.deliveryDeadline ?? 0)) {
          watch.state = "undeliverable";
          watch.reason =
            failure === "unknown"
              ? `Delivery outcome unknown; the notification may already have started a Turn, so it is not retried (${message})`
              : message;
        }
        void this.#persist(watch);
      }
      this.#trimUndeliverable();
      return;
    }
    const acknowledgedAt = Date.now();
    for (const watch of pending) {
      if (watch.watchAfterDelivery) {
        watch.mailDelivered = true;
        watch.watchAfterDelivery.deadline = acknowledgedAt + watch.watchAfterDelivery.timeoutMs;
        delete watch.delivering;
        await this.#checkpointDeliveredMail(watch);
        if (!watch.receiptWritePending) await this.#finishReceipt(watch);
      } else this.#remove(watch);
    }
  }

  async #checkpointDeliveredMail(mail: Watch) {
    try {
      // A send may return after close; the next owner still needs the receipt.
      await this.#write((store) => store.save(persisted(mail)), true);
      delete mail.receiptWritePending;
    } catch {
      // The write queue diagnoses the error. Keep the acknowledged body out of send retries.
      mail.receiptWritePending = true;
    }
  }

  /**
   * A client's notification is an event appended to its log. The append either
   * lands or fails locally, so a failure is retried within the delivery window.
   */
  async #deliverToClient(client: string, pending: readonly Watch[]): Promise<void> {
    for (const watch of pending) {
      delete watch.deliverGraceUntil;
      watch.delivering = true;
      watch.sendStarted = true;
    }
    try {
      if (!this.#clientEvents) throw new Error("This Runtime keeps no client events");
      await this.#clientEvents.append(
        client,
        pending.map((watch) => ({
          type: "watch" as const,
          ...(watch.hostId ? { hostId: watch.hostId } : {}),
          threadId: watch.threadId,
          outcome: watch.outcome ?? "notFound",
          deepLink: watch.hostId
            ? remoteThreadLink(watch.threadId, watch.hostId)
            : threadLink(watch.threadId),
          ...(watch.turnId ? { turnId: watch.turnId } : {}),
          ...(watch.outcome === "needsInput" && watch.interactionId
            ? { interactionId: watch.interactionId }
            : {}),
          ...(watch.harnessId ? { harnessId: watch.harnessId } : {}),
          ...(watch.refs?.length ? { refs: watch.refs } : {}),
          ...(watch.restartNote ? { note: watch.restartNote } : {}),
        })),
      );
      for (const watch of pending) this.#remove(watch);
    } catch (error) {
      this.#diagnose(error);
      for (const watch of pending) {
        delete watch.sendStarted;
        delete watch.delivering;
        if (Date.now() < (watch.deliveryDeadline ?? 0)) continue;
        watch.state = "undeliverable";
        watch.reason = error instanceof Error ? error.message : String(error);
        void this.#persist(watch);
      }
      this.#trimUndeliverable();
    }
  }

  /** The notified end of a watch must be another readable local Thread, or a local client with an event log. */
  async #checkNotified(
    threadId: string,
    notifyThreadId: string,
    timeoutMs: number,
    hostId?: string,
  ): Promise<void> {
    if (typeof notifyThreadId !== "string" || !notifyThreadId.trim())
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "Notified Thread is required; pass --notify <thread>",
      );
    if (isPeerOrigin(notifyThreadId))
      throw new DelegationControlError(
        "UNSUPPORTED",
        "Cross-host notify target is not supported; notify target must be a local Thread or local client",
      );
    if (!hostId && threadId === notifyThreadId)
      throw new DelegationControlError("INVALID_ARGUMENT", "A Thread cannot watch itself");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0)
      throw new DelegationControlError("INVALID_ARGUMENT", "timeoutMs must be a positive integer");
    const client = originClientName(notifyThreadId);
    if (client === undefined) {
      await this.#api.read({ threadId: notifyThreadId, view: "result" });
    } else if (!isValidClientName(client) || !this.#clientEvents) {
      throw new DelegationControlError(
        "INVALID_ARGUMENT",
        "The notified client is invalid or this Runtime keeps no client events",
      );
    }
  }

  /** Adds a watch or mailbox message, which exists only once it is saved. */
  async #add(watch: Watch, failure: string): Promise<void> {
    if (this.#closed) throw new DelegationControlError("INTERNAL_ERROR", "Host Runtime is closing");
    this.#watches.push(watch);
    try {
      await this.#persist(watch, true);
    } catch (error) {
      this.#remove(watch);
      throw new DelegationControlError("INTERNAL_ERROR", `${failure}: ${errorMessage(error)}`);
    }
    this.#schedule();
  }

  /**
   * Watches the Turn a mailbox message has just started. Nothing is read first, so a Turn that
   * has already ended is reported by the first observation instead of counting as terminal
   * before the watch began; if another Turn has started by then, the notification comes when
   * that one stops.
   */
  async #watchDelivered(
    threadId: string,
    { notifyThreadId, timeoutMs }: { notifyThreadId: string; timeoutMs: number },
  ): Promise<ThreadWatchResult> {
    const result: ThreadWatchResult = {
      threadId,
      notifyThreadId,
      state: "watching",
      status: "running",
      timeoutMs,
    };
    const existing = this.#watching(threadId, notifyThreadId);
    if (existing) return { ...result, timeoutMs: existing.timeoutMs };
    const now = Date.now();
    const watch: Watch = {
      id: randomUUID(),
      threadId,
      notifyThreadId,
      state: "watching",
      registeredAt: new Date(now).toISOString(),
      timeoutMs,
      deadline: now + timeoutMs,
    };
    await this.#add(watch, "Could not persist Thread watch");
    return result;
  }

  async #finishReceipt(mail: Watch) {
    await this.#enqueue(async () => {
      const index = this.#watches.indexOf(mail);
      if (index < 0 || mail.rebindHolds?.size || this.#closed) return;
      const promise = mail.watchAfterDelivery;
      if (!promise || this.#watching(mail.threadId, promise.notifyThreadId)) {
        await this.#store?.remove(mail.id);
        if (!this.#closed) this.#watches.splice(this.#watches.indexOf(mail), 1);
        return;
      }
      const deadline = promise.deadline ?? Date.now() + promise.timeoutMs;
      const watch: Watch = {
        id: mail.id,
        threadId: mail.threadId,
        notifyThreadId: promise.notifyThreadId,
        state: "watching",
        registeredAt: new Date(deadline - promise.timeoutMs).toISOString(),
        timeoutMs: promise.timeoutMs,
        deadline,
      };
      await this.#store?.save(persisted(watch));
      if (this.#closed) return;
      if (mail.rebindHolds) watch.rebindHolds = mail.rebindHolds;
      if (mail.adopted) watch.adopted = true;
      this.#watches.splice(this.#watches.indexOf(mail), 1, watch);
    }).catch(() => {});
  }

  #watching(threadId: string, notifyThreadId: string, hostId?: string): Watch | undefined {
    const normalizedHostId = normalizeHostId(hostId);
    return this.#watches.find(
      (watch) =>
        watch.state === "watching" &&
        watch.hostId === normalizedHostId &&
        watch.threadId === threadId &&
        watch.notifyThreadId === notifyThreadId,
    );
  }

  /** A sending Thread's title for the delivered text; read once, when the message is kept. */
  async #senderTitle(from: string | undefined): Promise<string | undefined> {
    if (!from || originClientName(from) !== undefined) return undefined;
    try {
      return (await this.#api.read({ threadId: from, view: "result" })).title;
    } catch {
      // The ID still identifies the sender.
      return undefined;
    }
  }

  /** Restored notifications wait until the notified Thread can be reached again. */
  async #subscriberReady(notifyThreadId: string, pending: readonly Watch[]): Promise<boolean> {
    const restored = pending.filter((watch) => watch.deliverGraceUntil !== undefined);
    if (restored.length === 0) return true;
    if (restored.some((watch) => Date.now() < (watch.deliverGraceUntil ?? 0))) {
      try {
        await this.#api.read({ threadId: notifyThreadId, view: "result" });
      } catch {
        return false;
      }
    }
    for (const watch of restored) {
      if (watch.notifyThreadId === notifyThreadId) delete watch.deliverGraceUntil;
    }
    return true;
  }

  #assertMailboxCapacity(threadId: string, message: string): void {
    const queued = this.#watches.filter(
      (entry) =>
        entry.state === "pendingDelivery" &&
        !entry.mailDelivered &&
        entry.notifyThreadId === threadId &&
        entry.message !== undefined,
    );
    const active = [
      ...queued.filter((entry) => entry.delivering),
      ...this.#expirePending(queued.filter((entry) => !entry.delivering)),
    ];
    const messageBytes = Buffer.byteLength(message, "utf8");
    const currentMessages = active.length;
    if (currentMessages >= MAX_MAILBOX_MESSAGES_PER_THREAD) {
      throw new DelegationControlError(
        "MAILBOX_FULL",
        `Mailbox for Thread ${threadId} already has ${MAX_MAILBOX_MESSAGES_PER_THREAD} pending messages`,
        { maxMessages: MAX_MAILBOX_MESSAGES_PER_THREAD, currentMessages },
      );
    }
    let currentBytes = 0;
    for (const entry of active) {
      currentBytes += Buffer.byteLength(entry.message ?? "", "utf8");
    }
    if (currentBytes + messageBytes > MAX_MAILBOX_BYTES_PER_THREAD) {
      throw new DelegationControlError(
        "MAILBOX_FULL",
        `Mailbox for Thread ${threadId} would exceed its ${MAX_MAILBOX_BYTES_PER_THREAD}-byte pending limit`,
        { maxBytes: MAX_MAILBOX_BYTES_PER_THREAD, currentBytes, messageBytes },
      );
    }
  }

  #expirePending(pending: readonly Watch[]): Watch[] {
    const now = Date.now();
    const active: Watch[] = [];
    let expired = false;
    for (const watch of pending) {
      if (watch.deliveryDeadline !== undefined && now >= watch.deliveryDeadline) {
        delete watch.delivering;
        watch.state = "undeliverable";
        watch.reason = "The delivery window ended before the Thread became free";
        void this.#persist(watch);
        expired = true;
      } else {
        active.push(watch);
      }
    }
    if (expired) this.#trimUndeliverable();
    return active;
  }

  #deliverable(watch: Watch): boolean {
    return (
      !this.#closed &&
      !watch.mailDelivered &&
      !watch.restoring &&
      (!watch.rebindHolds?.size || watch.message !== undefined) &&
      this.#watches.includes(watch) &&
      watch.state === "pendingDelivery" &&
      !this.#cancelling.has(targetKey(watch.hostId, watch.threadId))
    );
  }

  #persist(watch: Watch, required = false): Promise<void> {
    // An asynchronous observation or delivery may still hold a removed watch.
    if (!this.#watches.includes(watch)) return Promise.resolve();
    return this.#write((store) => store.save(persisted(watch)), required);
  }

  #write(
    operation: (store: DelegationWatchStore) => Promise<void>,
    required = false,
  ): Promise<void> {
    const store = this.#store;
    if (!store) return Promise.resolve();
    const next = this.#enqueue(() => operation(store));
    return required ? next : this.#writes;
  }

  #enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#writes.then(operation);
    this.#writes = next.then(() => undefined, this.#diagnose);
    return next;
  }

  #remove(watch: Watch): void {
    const index = this.#watches.indexOf(watch);
    if (index >= 0) this.#watches.splice(index, 1);
    void this.#write((store) => store.remove(watch.id));
  }

  #trimUndeliverable(): void {
    const undeliverable = this.#watches.filter((watch) => watch.state === "undeliverable");
    for (const watch of undeliverable.slice(0, -MAX_UNDELIVERABLE_ENTRIES)) this.#remove(watch);
  }
}
