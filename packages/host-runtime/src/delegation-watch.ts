import { HandoffNotices } from "./handoff-notices.js";
import {
  setNotice,
  formatSetNotice,
  isActiveWatchSet,
  readMemberTurn,
  roster,
  snapshot,
  settlement,
  watchSetSuppressesTurn,
  type WatchSetMember,
  type WatchSetSnapshot,
} from "./delegation-watch-set.js";
import type { DelegationWatchSetStore, PersistedWatchSet } from "./delegation-watch-set-store.js";
import {
  SuppressedWatchTurns,
  type ReceiverDelivery,
  type SuppressionOwners,
} from "./delegation-watch-notifications.js";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";

import {
  formatThreadWatchNotice,
  type ThreadHandoffReboundWatch,
  type ThreadHandoffInFlightWatch,
  type ThreadHandoffWatchRebindFailure,
} from "@codexhost/shared-contracts";

import {
  AUTOMATIC_THREAD_DELIVERY,
  DEFAULT_WATCH_TIMEOUT_MS,
  DelegationControlError,
  type DelegationControlApi,
  type DelegationThreadSnapshot,
  type DelegationTurnNotifier,
  type ThreadCancelResult,
  type ThreadReadInput,
  type ThreadSendMailboxResult,
  type ThreadSendResult,
  type ThreadUnwatchInput,
  type ThreadUnwatchResult,
  type WatchSetLookup,
  type ThreadWatchInput,
  type ThreadWatchListResult,
  type ThreadWatchOutcome,
  type ThreadWatchResult,
} from "./delegation-types.js";
import {
  persistedWatch as persisted,
  watchEntry,
  type DelegationWatchStore,
  type PersistedWatch,
} from "./delegation-watch-store.js";
import { threadWatchLabel } from "./delegation-title.js";
import type { NewClientEvent } from "./external-client-events.js";
import {
  clientOrigin,
  isPeerOrigin,
  isSyntheticOrigin,
  originClientName,
} from "./external-client-origin.js";
import { isValidClientName, LOCAL_CLI_CLIENT_NAME } from "./external-clients.js";
import { raceWithAbort, remoteThreadLink } from "./remote-peer-delegation.js";
import { runInOfficialStatusProbe } from "./codex-runtime/official-runtime-scope.js";

/** Where notifications for an external client go instead of a new Turn. */
export interface ClientEventSink {
  append(client: string, events: readonly NewClientEvent[]): Promise<unknown>;
}

export type RemoteWatchReadFn = (
  hostId: string,
  threadId: string,
  options: { timeoutMs: number; signal: AbortSignal },
  range?: ReadRange,
) => Promise<DelegationThreadSnapshot>;

export { DEFAULT_WATCH_TIMEOUT_MS };
/** Maximum pending mailbox messages kept for one recipient Thread. */
export const MAX_MAILBOX_MESSAGES_PER_THREAD = 50;
/** Maximum total UTF-8 bytes of pending mailbox messages kept for one recipient Thread. */
export const MAX_MAILBOX_BYTES_PER_THREAD = 256 * 1024;
/** Fallback poll interval for local watches; real-time idle events nudge immediately. */
const DEFAULT_POLL_INTERVAL_MS = 15_000;
/** Fallback poll interval for remote Peer watches when real-time nudges are missed. */
const DEFAULT_REMOTE_POLL_INTERVAL_MS = 12_000;
/** Per-read timeout for remote Peer watch observations so slow Peers never stall local work. */
const DEFAULT_REMOTE_READ_TIMEOUT_MS = 8_000;
/** Maximum concurrent in-flight remote observations across Peers. */
const MAX_CONCURRENT_REMOTE_READS = 8;
/** How long a fired notification may wait for a busy or unreachable subscriber. */
const DELIVERY_WINDOW_MS = 6 * 60 * 60_000;
const MAX_UNDELIVERABLE_ENTRIES = 50;
const MAX_DELIVERED_WATCH_TURNS = 512;
/** Reads failing for this long are reported instead of waiting for the timeout. */
const UNREADABLE_GRACE_MS = 60_000;
const REMOTE_UNREADABLE_GRACE_MS = 90_000;
/** After a restart, how long restored watches wait for their Host sessions to register again. */
const DEFAULT_RESTORE_GRACE_MS = 5 * 60_000;
const MAILBOX_HEADER =
  "[codexhost mailbox] Messages sent to you while you were busy, oldest first:";

type ReadRange = Pick<ThreadReadInput, "view" | "from" | "to" | "watchTurnIds">;
function observationRange(rows: Watch[]): ReadRange {
  const watchTurnIds = rows.flatMap((w) =>
    w.member?.requestedTurnId ? [w.member.requestedTurnId] : [],
  );
  return watchTurnIds.length ? { view: "result", watchTurnIds } : { view: "result" };
}

interface Barrier {
  record: PersistedWatchSet;
  initial?: PromiseWithResolvers<void>;
  registration?: Promise<WatchSetSnapshot>;
  rebindPending?: boolean;
}
interface Watch extends PersistedWatch {
  sendStarted?: boolean;
  /** A failed receipt checkpoint is retried while the mail waits for release. */
  receiptWritePending?: boolean;
  barrier?: Barrier;
  member?: WatchSetMember;
  cursor?: { turnNumber?: number; scannedTo?: number };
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
  /** Local watch requires one full Turn-history observation before using lightweight status probes. */
  needsHistorySync?: boolean;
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

function terminal(status: DelegationThreadSnapshot["status"]): boolean {
  return status === "completed" || status === "failed" || status === "interrupted";
}

function isActiveWatch(watch: Watch, now: number): boolean {
  if (watch.mailDelivered) return false;
  return (
    (watch.state === "watching" && watch.deadline > now) ||
    (watch.state === "pendingDelivery" &&
      (watch.delivering === true || (watch.deliveryDeadline ?? 0) > now))
  );
}

function hasDeliveryOrReceipt(watch: Watch): boolean {
  return !!(
    watch.sendStarted ||
    watch.mailDelivered ||
    Date.now() < (watch.deliveryDeadline ?? Infinity)
  );
}

interface DeliveryResult {
  outcome: "delivered" | "rejected" | "permanent" | "unknown";
  turnId?: string | undefined;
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
  const singles = watches.filter((w) => !w.barrier);
  const summaries = watches.flatMap((w) => (w.barrier ? [formatSetNotice(w.barrier.record)] : []));
  if (!singles.length) return summaries.join("\n\n");
  return [
    formatThreadWatchNotice(
      singles.map((watch) => {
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
    ),
    ...summaries,
  ].join("\n\n");
}

/**
 * One-shot notifications when a watched Thread stops, built only on the public
 * `read` and `send` operations, so it is independent of Harness, Desktop and
 * delegation lineage. With a store, watches survive a Host Runtime restart: a
 * send whose outcome was not recorded before the restart is made again, so a
 * restart may repeat a notification but does not lose one.
 */
export class DelegationWatchService {
  readonly #unsaved = new Set<PersistedWatchSet>();
  readonly #sets = new Map<string, Barrier>();
  readonly #setStore: DelegationWatchSetStore | undefined;
  readonly #remoteReads = new Set<Promise<void>>();
  readonly #api: Pick<DelegationControlApi, "read" | "send">;
  readonly #pollIntervalMs: number;
  readonly #remotePollIntervalMs: number;
  readonly #remoteReadTimeoutMs: number;
  readonly #unreadableGraceMs: number;
  readonly #remoteUnreadableGraceMs: number;
  readonly #readRemote: RemoteWatchReadFn;
  readonly #diagnose: (error: unknown) => void;
  readonly #store: DelegationWatchStore | undefined;
  readonly #clientEvents: ClientEventSink | undefined;
  readonly #restoreGraceMs: number;
  readonly #ready: Promise<void>;
  readonly #watches: Watch[] = [];
  readonly #rebindHolds = new Map<string, PromiseWithResolvers<void> & { applying: boolean }>();
  readonly #deliveredWatchTurns = new Set<string>();
  readonly #suppressedTurns: SuppressedWatchTurns;
  readonly #handoffNotices: HandoffNotices;
  // The watch tick awaits each receiver's batched send before starting the next one.
  #receiverDelivery: (ReceiverDelivery & { readonly batch: readonly Watch[] }) | undefined;
  readonly #cancelling = new Map<string, number>();
  readonly #inFlightTargets = new Set<string>();
  readonly #closeAbort = new AbortController();
  #writes: Promise<void> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #timerFireAt: number | undefined;
  #ticking = false;
  #nudgePending = false;
  #closed = false;
  #restoring = true;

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
      setStore?: DelegationWatchSetStore;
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
    this.#readRemote =
      options.readRemote ??
      ((hostId, threadId, _options, range) =>
        api.read({ hostId, threadId, view: "result", ...range }));
    this.#diagnose = options.diagnose ?? (() => undefined);
    this.#suppressedTurns = new SuppressedWatchTurns(this.#diagnose);
    this.#store = options.store;
    this.#handoffNotices = new HandoffNotices(options.store, this.#diagnose);
    this.#clientEvents = options.clientEvents;
    this.#restoreGraceMs = options.restoreGraceMs ?? DEFAULT_RESTORE_GRACE_MS;
    this.#setStore = options.setStore;
    this.#ready = this.#restore()
      .catch(this.#diagnose)
      .then(() => {
        this.#restoring = false;
        this.#schedule();
      });
  }
  #setRow(barrier: Barrier, member?: WatchSetMember): Watch {
    const { record } = barrier;
    return {
      barrier,
      ...(member ? { member } : {}),
      id: record.watchSetId,
      threadId: member?.threadId ?? record.notifyThreadId,
      ...(member?.hostId ? { hostId: member.hostId } : {}),
      notifyThreadId: record.notifyThreadId,
      state: member ? "watching" : "pendingDelivery",
      registeredAt: new Date().toISOString(),
      deadline: record.deadline,
      timeoutMs: record.deadline - Date.now(),
      ...(record.deliveryDeadline ? { deliveryDeadline: record.deliveryDeadline } : {}),
    };
  }
  async watchAll(record: PersistedWatchSet) {
    if (this.#restoring) await this.#ready;
    while (this.#rebindHolds.get(record.notifyThreadId)?.applying)
      await this.#rebindHolds.get(record.notifyThreadId)!.promise;
    if (this.#closed) throw new DelegationControlError("INTERNAL_ERROR", "Host Runtime is closing");
    if (record.requestId) {
      for (const existing of this.#sets.values()) {
        if (
          existing.record.notifyThreadId !== record.notifyThreadId ||
          existing.record.requestId !== record.requestId
        )
          continue;
        if (roster(existing.record.members) !== roster(record.members))
          throw new DelegationControlError("CONFLICT", "requestId already names another watch set");
        return existing.registration ?? snapshot(existing.record);
      }
    }
    const barrier: Barrier = { record, initial: Promise.withResolvers<void>() };
    this.#sets.set(record.watchSetId, barrier);
    barrier.registration = this.#registerSet(barrier);
    try {
      return await barrier.registration;
    } catch (error) {
      this.#detach(barrier);
      this.#unsaved.delete(record);
      this.#sets.delete(record.watchSetId);
      throw error;
    } finally {
      delete barrier.registration;
      delete barrier.initial;
      this.#schedule();
    }
  }

  async #registerSet(barrier: Barrier) {
    const { record } = barrier,
      rows = record.members.map((member) => this.#setRow(barrier, member));
    const expired = new DelegationControlError(
      "RUNTIME_UNREACHABLE",
      "Watch set registration timed out",
      { timedOut: true },
    );
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.#closeAbort.signal]);
    const guard = () => {
      if (signal.aborted || Date.now() >= record.deadline) throw expired;
    };
    signal.addEventListener("abort", () => barrier.initial?.resolve(), { once: true });
    let timer: ReturnType<typeof setTimeout>;
    const expire = () => {
      const remaining = record.deadline - Date.now();
      if (remaining <= 0) controller.abort(expired);
      else timer = setTimeout(expire, Math.min(remaining, 2147483647)).unref();
    };
    expire();
    let publication: Promise<void> | undefined;
    let saved = false;
    this.#watches.push(...rows);
    try {
      const check = async () => {
        await this.#checkLocalReceiver(record.notifyThreadId);
        guard();
        await Promise.all(
          rows.map(async (row) => {
            try {
              await this.#readTarget(row.hostId, row.threadId, undefined, signal);
            } catch (error) {
              if (!["THREAD_NOT_FOUND", "RUNTIME_UNREACHABLE"].includes(errorCode(error) ?? ""))
                throw error;
            }
          }),
        );
      };
      await raceWithAbort(check(), signal);
      guard();
      publication = this.#setStore?.save(structuredClone(record), guard);
      if (publication) await raceWithAbort(publication, signal);
      guard();
      saved = true;
      const reread = async (row: Watch) => {
        const epoch = row.nudgeEpoch;
        if (this.#held(row) || !this.#watches.includes(row)) return;
        await this.#observeRow(
          row,
          this.#readTarget(row.hostId, row.threadId, observationRange([row]), signal),
          signal,
        );
        if (row.nudgeEpoch === epoch) {
          row.nextObserveAt =
            Date.now() + (row.hostId ? this.#remotePollIntervalMs : this.#pollIntervalMs);
        }
      };
      await Promise.race([Promise.all(rows.map(reread)), barrier.initial!.promise]);
      if (this.#closed) throw expired;
      controller.abort();
      this.#assess(barrier);
      await this.#saveSet(record);
      return snapshot(record);
    } catch (error) {
      controller.abort(error);
      const cleanup = publication?.then(
        () => this.#setStore?.remove(record.watchSetId),
        () => {},
      );
      if (saved) await cleanup;
      else void cleanup?.catch(this.#diagnose);
      throw signal.reason === expired ? expired : error;
    } finally {
      clearTimeout(timer!);
    }
  }

  #held(watch: Watch) {
    return this.#cancelling.has(targetKey(watch.hostId, watch.threadId));
  }
  #detach(barrier: Barrier) {
    for (let i = this.#watches.length - 1; i >= 0; i--)
      if (this.#watches[i]?.barrier === barrier) this.#watches.splice(i, 1);
  }
  #assess(barrier: Barrier) {
    const { record } = barrier;
    if (record.deliveryState !== "watching") return;
    const held = record.members.some((m) => this.#cancelling.has(targetKey(m.hostId, m.threadId)));
    const reason = settlement(record.members, held ? Infinity : record.deadline);
    if (!reason) return;
    this.#detach(barrier);
    record.reason = reason;
    record.deliveryDeadline = Date.now() + DELIVERY_WINDOW_MS;
    record.deliveryState = barrier.initial ? "settled" : "pendingDelivery";
    if (barrier.initial) barrier.initial.resolve();
    else this.#watches.push(this.#setRow(barrier));
  }
  #saveSet(record: PersistedWatchSet) {
    record.revision++;
    const final = ["settled", "delivered", "revoked"].includes(record.deliveryState);
    const value = structuredClone(record);

    return this.#enqueue(async () => {
      if (final) {
        await this.#setStore?.remove(value.watchSetId);
        setTimeout(() => this.#sets.delete(value.watchSetId), 300000).unref();
      } else {
        // An earlier queued rebind may have committed while this snapshot waited.
        value.notifyThreadId = record.notifyThreadId;
        await this.#setStore?.save(value);
      }
      this.#unsaved.delete(record);
    }).catch((error) => {
      this.#unsaved.add(record);
      this.#schedule();
      throw error;
    });
  }
  #owned(input: WatchSetLookup) {
    const entry = this.#sets.get(input.watchSetId);
    if (!entry || entry.initial || entry.record.notifyThreadId !== input.notifyThreadId)
      throw new DelegationControlError("FORBIDDEN", "Watch set unavailable to this receiver");
    return entry;
  }
  async getWatchSetSnapshot(input: WatchSetLookup) {
    await this.#ready;
    return snapshot(this.#owned(input).record);
  }
  async unwatchAll(input: WatchSetLookup) {
    await this.#ready;
    while (this.#rebindHolds.has(input.notifyThreadId)) {
      this.#owned(input);
      await this.#rebindHolds.get(input.notifyThreadId)!.promise;
    }
    const barrier = this.#owned(input),
      { record } = barrier;
    const inFlight = record.deliveryState === "inFlight",
      removed = ["watching", "pendingDelivery", "undeliverable", "deliveryUnknown"].includes(
        record.deliveryState,
      );
    if (removed) {
      const previous = record.deliveryState;
      record.deliveryState = "revoked";
      try {
        await this.#saveSet(record);
      } catch (error) {
        record.deliveryState = previous;
        throw error;
      }
      this.#detach(barrier);
      this.#suppressedTurns.finish(record, "removed");
    }
    return { watchSetId: record.watchSetId, inFlight, removed };
  }

  #handoffSubscriptions(source: string) {
    if (isSyntheticOrigin(source)) return [];
    const deliveryRows = new Map<Barrier, Watch>();
    const singles = this.#watches.flatMap((watch) => {
      if (watch.barrier) {
        if (!watch.member) deliveryRows.set(watch.barrier, watch);
        return [];
      }
      const mail = watch.message !== undefined;
      const subscriber = mail ? watch.watchAfterDelivery : watch;
      if (subscriber?.notifyThreadId !== source || watch.state === "undeliverable") return [];
      if (watch.state === "pendingDelivery" && !hasDeliveryOrReceipt(watch)) return [];
      const identity = {
        id: watch.id,
        provider: "thread-watch",
        kind: mail ? "watchAfterDelivery" : "watch",
        threadId: watch.threadId,
        ...(watch.hostId ? { hostId: watch.hostId } : {}),
      };
      return [
        {
          watch,
          subscriber,
          identity,
          previousState: mail ? "afterDelivery" : watch.state,
          inFlight: !mail && !!watch.sendStarted,
        },
      ];
    });
    const sets = [...this.#sets.values()].flatMap((barrier) => {
      const { record } = barrier;
      if (barrier.initial || record.notifyThreadId !== source) return [];
      const state = record.deliveryState;
      const deliveryRow = deliveryRows.get(barrier);
      const inFlight = state === "inFlight" && (!deliveryRow || !!deliveryRow.sendStarted);
      const pending = state === "pendingDelivery" || (state === "inFlight" && !inFlight);
      if (
        !inFlight &&
        state !== "watching" &&
        !(pending && Date.now() < (record.deliveryDeadline ?? Infinity))
      )
        return [];
      return [
        {
          barrier,
          deliveryRow,
          previousState: pending ? "pendingDelivery" : state,
          inFlight,
          identity: {
            id: record.watchSetId,
            provider: "thread-watch",
            kind: "watchSet",
            memberCount: record.members.length,
          },
        },
      ];
    });
    return [...singles, ...sets];
  }

  #rebindSnapshot(source: string) {
    const subscriptions = this.#handoffSubscriptions(source);
    const items = subscriptions
      .filter((item) => !item.inFlight)
      .map((item) => ({
        ...item.identity,
        previousState: item.previousState,
        ...("watch" in item ? { outcome: item.watch.outcome } : {}),
      }));
    return { subscriptions, items };
  }

  async previewWatchRebind(source: string) {
    await this.#ready;
    if (this.#closed) throw new Error("Host Runtime is closing");
    return this.#rebindSnapshot(source).items;
  }

  #checkRebindTarget(target: string, owner: Watch | Barrier, movingIds: ReadonlySet<string>): void {
    if ("record" in owner) {
      const { record } = owner;
      if (record.members.some((member) => !member.hostId && member.threadId === target))
        throw new DelegationControlError(
          "CONFLICT",
          "The target Thread is a member of this watch set.",
        );
      if (
        record.requestId &&
        [...this.#sets.values()].some(
          ({ record: other }) =>
            other !== record &&
            other.notifyThreadId === target &&
            other.requestId === record.requestId,
        )
      )
        throw new DelegationControlError(
          "CONFLICT",
          "The target Thread already owns a set with this requestId.",
        );
      return;
    }
    if (!owner.hostId && owner.threadId === target)
      throw new DelegationControlError("CONFLICT", "The target Thread cannot watch itself.");
    if (owner.watchAfterDelivery || owner.state === "watching") {
      const existing = this.#watching(owner.threadId, target, owner.hostId);
      const promised = this.#watches.some(
        (other) =>
          other.hostId === owner.hostId &&
          other.threadId === owner.threadId &&
          other.watchAfterDelivery?.notifyThreadId === target &&
          other.state === "pendingDelivery" &&
          !movingIds.has(other.id) &&
          hasDeliveryOrReceipt(other),
      );
      if ((existing && (!owner.watchAfterDelivery || !movingIds.has(existing.id))) || promised)
        throw new DelegationControlError(
          "CONFLICT",
          "The target Thread already owns a watch or mailbox promise for this Thread.",
        );
      return;
    }
    if (
      this.#watches.some(
        (other) =>
          other !== owner &&
          !other.barrier &&
          other.message === undefined &&
          other.hostId === owner.hostId &&
          other.threadId === owner.threadId &&
          other.notifyThreadId === target &&
          other.state === owner.state &&
          owner.turnId === other.turnId &&
          owner.outcome === other.outcome &&
          owner.interactionId === other.interactionId &&
          hasDeliveryOrReceipt(other),
      )
    )
      throw new DelegationControlError(
        "CONFLICT",
        "The target Thread already owns a matching watch.",
      );
  }

  async beginWatchRebind(source: string) {
    await this.#ready;
    if (this.#closed) throw new Error("Host Runtime is closing");
    if (this.#rebindHolds.has(source))
      throw new DelegationControlError("THREAD_BUSY", "Watch handoff busy for this source Thread");
    const hold = { ...Promise.withResolvers<void>(), applying: false };
    this.#rebindHolds.set(source, hold);
    const { subscriptions, items } = this.#rebindSnapshot(source);
    const inFlightWatches: ThreadHandoffInFlightWatch[] = [];
    const inFlightIds = new Set<string>();
    const retainInFlight = ({ identity, inFlight }: (typeof subscriptions)[number]) => {
      if (!inFlight || inFlightIds.has(identity.id)) return;
      inFlightIds.add(identity.id);
      inFlightWatches.push({ ...identity, reason: "Notification send already started" });
    };
    const cut = (active: typeof subscriptions) => {
      active.forEach(retainInFlight);
      // A send can finish and disappear from the live rows while injection is being accepted.
      return {
        watchIds: [...new Set([...active.map(({ identity }) => identity.id), ...inFlightIds])],
        inFlightWatches: [...inFlightWatches],
      };
    };
    const movedSets: Barrier[] = [];
    let needsImmediateTick = subscriptions.length > 0;
    return {
      items,
      ...cut(subscriptions),
      snapshotForReturn: () => cut(this.#handoffSubscriptions(source)),
      release: () => {
        if (this.#rebindHolds.get(source) !== hold) return;
        this.#rebindHolds.delete(source);
        for (const barrier of movedSets) delete barrier.rebindPending;
        hold.resolve();
        if (needsImmediateTick || this.#handoffSubscriptions(source).length > 0) {
          this.#schedule(0);
        }
      },
      apply: async (target: string, watchIds?: readonly string[], beforePublish?: () => void) => {
        hold.applying = true;
        const registrations = [...this.#sets.values()].flatMap(({ record, registration }) =>
          record.notifyThreadId === source && registration ? [registration] : [],
        );
        // Registration checkpoints use the same write queue; wait before entering it.
        if (registrations.length) await Promise.allSettled(registrations);
        return this.#enqueue(async () => {
          beforePublish?.();
          const reboundWatches: ThreadHandoffReboundWatch[] = [];
          const watchRebindFailures: ThreadHandoffWatchRebindFailure[] = [];
          const active = this.#closed ? subscriptions : this.#handoffSubscriptions(source);
          const movingIds = new Set(watchIds ?? active.map(({ identity }) => identity.id));
          if (watchIds) {
            // A previous attempt may already have published some of these exact IDs.
            for (const { identity, previousState } of this.#handoffSubscriptions(target)) {
              if (movingIds.has(identity.id))
                reboundWatches.push({ ...identity, previousState, status: "rebound" });
            }
          }
          for (const item of active) {
            const { identity, previousState } = item;
            if (!movingIds.has(identity.id)) continue;
            retainInFlight(item);
            if (inFlightIds.has(identity.id)) continue;
            try {
              this.#closeAbort.signal.throwIfAborted();
              const checkTarget = () => {
                beforePublish?.();
                this.#checkRebindTarget(
                  target,
                  "barrier" in item ? item.barrier : item.watch,
                  movingIds,
                );
              };
              if ("barrier" in item) {
                const { barrier } = item;
                const expired = () =>
                  (barrier.record.deliveryState === "pendingDelivery" ||
                    barrier.record.deliveryState === "inFlight") &&
                  Date.now() >= (barrier.record.deliveryDeadline ?? Infinity);
                if (expired()) continue;
                checkTarget();
                const nextRecord = structuredClone(barrier.record);
                nextRecord.notifyThreadId = target;
                if (nextRecord.deliveryState === "inFlight")
                  nextRecord.deliveryState = "pendingDelivery";
                let expiredBeforePublish = false;
                try {
                  await this.#setStore?.save(nextRecord, () => {
                    this.#closeAbort.signal.throwIfAborted();
                    if (expired()) {
                      expiredBeforePublish = true;
                      throw new Error("Watch set delivery window expired");
                    }
                    checkTarget();
                  });
                } catch (error) {
                  if (expiredBeforePublish) continue;
                  throw error;
                }
                barrier.record.notifyThreadId = target;
                if (barrier.record.deliveryState === "inFlight")
                  barrier.record.deliveryState = "pendingDelivery";
                if (item.deliveryRow) delete item.deliveryRow.delivering;
                barrier.rebindPending = true;
                movedSets.push(barrier);
                for (const row of this.#watches) {
                  if (row.barrier !== barrier) continue;
                  row.notifyThreadId = target;
                  if (!row.member) row.threadId = target;
                }
              } else {
                if (!this.#watches.includes(item.watch)) continue;
                checkTarget();
                const record = persisted(item.watch);
                (record.watchAfterDelivery ?? record).notifyThreadId = target;
                await this.#store?.save(record, checkTarget);
                if (!this.#watches.includes(item.watch)) continue;
                item.subscriber.notifyThreadId = target;
              }
              reboundWatches.push({ ...identity, previousState, status: "rebound" });
              needsImmediateTick = true;
            } catch (error) {
              beforePublish?.();
              if (!(error instanceof DelegationControlError && error.code === "CONFLICT"))
                this.#diagnose(error);
              watchRebindFailures.push({
                ...identity,
                ...(error instanceof DelegationControlError ? { code: error.code } : {}),
                message: errorMessage(error).trim() || "Watch write failed",
              });
            }
          }
          if (watchIds) {
            const reported = new Set(
              [...reboundWatches, ...inFlightWatches, ...watchRebindFailures].map(({ id }) => id),
            );
            for (const id of movingIds) {
              if (!reported.has(id))
                watchRebindFailures.push({
                  id,
                  provider: "thread-watch",
                  code: "OUTCOME_UNKNOWN",
                  message:
                    "The Host could not verify the transfer for this watch ID. The subscription may already have finished or been removed.",
                });
            }
          }
          return {
            reboundWatches,
            inFlightWatches: watchIds
              ? inFlightWatches.filter(({ id }) => movingIds.has(id))
              : inFlightWatches,
            watchRebindFailures,
          };
        });
      },
    };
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
          !watch.barrier &&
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
        nextObserveAt: now + (hostId ? this.#remotePollIntervalMs : this.#pollIntervalMs),
        nudgeEpoch: 0,
        ...(target.title ? { title: target.title } : {}),
      },
      "Could not persist Thread watch",
    );
    return { ...result, state: "watching" };
  }

  async handoffNotifications(
    source: string,
    target: string,
    operationId?: string,
    beforePublish?: () => void,
  ) {
    await this.#ready;
    if (this.#closed) throw new DelegationControlError("INTERNAL_ERROR", "Host Runtime is closing");
    await this.#enqueue(() =>
      this.#handoffNotices.register(source, target, operationId, beforePublish),
    );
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

  async watches(receiver?: string): Promise<ThreadWatchListResult> {
    await this.#ready;
    const watches = [
      ...this.#watches.filter((w) => !w.barrier),
      ...this.#handoffNotices.active.values(),
    ];
    const targets = new Map(watches.map((w) => [targetKey(w.hostId, w.threadId), w]));
    const snapshots = new Map(
      await Promise.all(
        [...targets].map(
          async ([key, w]) =>
            [key, await this.#readTarget(w.hostId, w.threadId).catch(() => undefined)] as const,
        ),
      ),
    );
    const now = Date.now();
    const watchSets = [...this.#sets.values()]
      .filter(
        (b) =>
          (b.record.notifyThreadId === receiver ||
            (receiver === clientOrigin(LOCAL_CLI_CLIENT_NAME) &&
              !originClientName(b.record.notifyThreadId))) &&
          !b.initial &&
          ["watching", "pendingDelivery", "inFlight", "undeliverable", "deliveryUnknown"].includes(
            b.record.deliveryState,
          ),
      )
      .map((b) => snapshot(b.record));
    return {
      ...(watchSets.length ? { watchSets } : {}),
      watches: watches
        .filter(
          (watch) =>
            this.#watches.includes(watch) ||
            watch === this.#handoffNotices.active.get(watch.threadId),
        )
        .map((w) => {
          const page = snapshots.get(targetKey(w.hostId, w.threadId)),
            taskName = page?.title || w.title;
          const registered = Date.parse(w.registeredAt);
          return {
            ...watchEntry(w),
            ...(taskName ? { taskName } : {}),
            ...(page ? { threadStatus: page.status } : {}),
            ...(Number.isFinite(registered) ? { watchedForMs: Math.max(0, now - registered) } : {}),
          };
        }),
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
      if (watch.barrier) continue;
      if (threadId !== undefined && watch.threadId !== threadId) continue;
      while (this.#rebindHolds.has(notifyThreadId)) {
        await this.#rebindHolds.get(notifyThreadId)!.promise;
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
        this.#suppressedTurns.finish(watch, "removed");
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
          const reconcile = async () => {
            for (const watch of [...this.#watches]) {
              if (
                watch.hostId !== normalizedHostId ||
                watch.threadId !== threadId ||
                watch.message !== undefined
              )
                continue;
              if (!watch.barrier) this.#remove(watch);
              else if (
                watch.member &&
                (!watch.member.requestedTurnId || watch.member.requestedTurnId === result.turnId)
              ) {
                Object.assign(watch.member, {
                  state: "cancelled",
                  lastObservedAt: new Date().toISOString(),
                });
                this.#assess(watch.barrier);
                if (!watch.barrier.initial)
                  await this.#saveSet(watch.barrier.record).catch(this.#diagnose);
              }
            }
            await this.#writes;
          };
          if (this.#restoring) void this.#ready.then(reconcile).catch(this.#diagnose);
          else await reconcile();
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
      for (const watch of this.#watches) {
        if (watch.hostId === normalizedHostId && watch.threadId === threadId)
          watch.observationGeneration = (watch.observationGeneration ?? 0) + 1;
      }
      return await operation();
    } finally {
      const remaining = (this.#cancelling.get(key) ?? 1) - 1;
      if (remaining > 0) this.#cancelling.set(key, remaining);
      else {
        this.#cancelling.delete(key);
        if (this.#watches.some((w) => w.member && targetKey(w.hostId, w.threadId) === key))
          this.nudge(threadId, hostId);
        else this.#schedule();
      }
    }
  }

  suppressesTurnNotification(
    threadId: string,
    turnId: string,
    status: "completed" | "failed",
    notify?: DelegationTurnNotifier,
  ): boolean {
    if (this.#closed) return false;
    if (this.#deliveredWatchTurns.has(JSON.stringify([threadId, turnId, status]))) return true;
    const now = Date.now();
    const owners: SuppressionOwners = new Map();
    const delivery =
      status === "completed" && this.#receiverDelivery?.threadId === threadId
        ? this.#receiverDelivery
        : undefined;
    let receiverInFlight = false;
    let watchedTurn = false;
    for (const watch of this.#watches) {
      if (watch.barrier || isSyntheticOrigin(watch.notifyThreadId)) continue;
      if (!isActiveWatch(watch, now)) continue;
      if (watch.notifyThreadId === threadId) {
        if (status === "completed") owners.set(watch, "receiver");
      } else if (
        !watch.hostId &&
        watch.threadId === threadId &&
        ((watch.state === "watching" && !this.#held(watch)) ||
          (watch.turnId === turnId && watch.outcome === status))
      ) {
        owners.set(watch, "watched");
        watchedTurn = true;
      }
    }
    for (const { initial, record } of this.#sets.values()) {
      if (
        !initial &&
        watchSetSuppressesTurn(
          record,
          threadId,
          turnId,
          status,
          now,
          this.#cancelling.has(threadId),
        )
      ) {
        if (record.deliveryState === "delivered") return true;
        const role = record.notifyThreadId === threadId ? "receiver" : "watched";
        owners.set(record, role);
        if (role === "watched") watchedTurn = true;
      }
    }
    if (delivery) {
      for (const watch of delivery.batch) {
        if (watch.sendStarted && owners.delete(watch.barrier?.record ?? watch))
          receiverInFlight = true;
      }
      if (receiverInFlight) {
        // Other receiver waits can change before send acknowledges the turn.
        if (!watchedTurn) owners.clear();
        owners.set(delivery, "receiver");
      }
    }
    return (
      owners.size > 0 &&
      ((!watchedTurn && !receiverInFlight) ||
        !notify ||
        this.#suppressedTurns.retain({ threadId, turnId, status, notify, owners }))
    );
  }

  #receiverStillWaiting(threadId: string): boolean {
    const now = Date.now();
    if (
      this.#watches.some(
        (w) => !w.barrier && w.notifyThreadId === threadId && isActiveWatch(w, now),
      )
    )
      return true;
    for (const { initial, record } of this.#sets.values()) {
      if (!initial && record.notifyThreadId === threadId && isActiveWatchSet(record, now))
        return true;
    }
    return false;
  }

  /** Triggers an immediate check when a watched or notified Thread becomes idle, or a remote Peer emits an event. */
  nudge(threadId?: string, hostId?: string): void {
    if (this.#closed) return;
    const normalizedHostId = normalizeHostId(hostId);
    let relevant = false;
    for (const w of this.#watches) {
      if (w.state === "undeliverable") continue;
      const all = !normalizedHostId && !threadId;
      const target = w.hostId === normalizedHostId && (!threadId || w.threadId === threadId);
      if (w.state === "watching" && (all || target)) {
        w.nextObserveAt = 0;
        w.nudgeEpoch = (w.nudgeEpoch ?? 0) + 1;
        if (all && !w.hostId) w.needsHistorySync = true;
        relevant = true;
      } else if (
        !normalizedHostId &&
        w.state === "pendingDelivery" &&
        (all || w.notifyThreadId === threadId)
      ) {
        relevant = true;
      }
    }
    if (!relevant) return;
    this.#schedule(0);
  }

  /** Stops work in this process. Stored watches stay on disk for the next Runtime. */
  close(): void {
    this.#closed = true;
    this.#nudgePending = false;
    for (const hold of this.#rebindHolds.values()) hold.resolve();
    this.#rebindHolds.clear();
    this.#closeAbort.abort(new Error("Host Runtime is closing"));
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#timerFireAt = undefined;
    this.#watches.length = 0;
    this.#deliveredWatchTurns.clear();
    this.#suppressedTurns.clear();
  }

  async #restore() {
    const adopt = async <T>(
      store: { adopt(): Promise<T[]> } | undefined,
      resume: (r: T) => void,
    ) => {
      try {
        for (const record of (await store?.adopt()) ?? []) {
          if (this.#closed) return;
          try {
            resume(record);
          } catch (error) {
            this.#diagnose(error);
          }
        }
      } catch (error) {
        this.#diagnose(error);
      }
    };
    const resume = (watch: Watch) => {
      const graceUntil = Date.now() + this.#restoreGraceMs;
      if (watch.mailDelivered) {
        watch.crossedRestart = true;
        if (watch.watchAfterDelivery && watch.watchAfterDelivery.deadline === undefined) {
          watch.watchAfterDelivery.deadline = Date.now() + watch.watchAfterDelivery.timeoutMs;
          watch.receiptWritePending = true;
        }
      }
      const sending = watch.delivering;
      delete watch.delivering;
      if (watch.state === "watching" && !watch.hostId) {
        watch.observeGraceUntil = graceUntil;
        watch.crossedRestart = !watch.member || watch.member.state === "running";
        watch.needsHistorySync = true;
      }
      this.#watches.push(watch);
      watch.deliverGraceUntil = graceUntil;
      if (
        watch.state === "pendingDelivery" &&
        !watch.mailDelivered &&
        Date.now() >= (watch.deliveryDeadline ?? 0)
      ) {
        this.#markUndeliverable(
          watch,
          "The delivery window ended while the Host Runtime was stopped",
          sending ? "unknown" : "permanent",
        );
      } else if (sending) void this.#persist(watch);
    };
    const noticeRecords: PersistedWatch[] = [];
    await Promise.all([
      adopt(this.#store, (r) => {
        if (r.handoffNotice || r.handoffNoticeReceipt || r.handoffNoticeRetry)
          noticeRecords.push(r);
        else resume({ ...r });
      }),
      adopt(this.#setStore, (record) => {
        const barrier = { record };
        if (record.deliveryState === "watching") {
          const rows = record.members
            .filter((m) => m.state !== "completed")
            .map((m) => this.#setRow(barrier, m));
          rows.forEach(resume);
        } else if (record.deliveryState === "pendingDelivery") resume(this.#setRow(barrier));
        else if (record.deliveryState === "inFlight") {
          record.deliveryState = "deliveryUnknown";
          void this.#saveSet(record).catch(this.#diagnose);
        }
        this.#sets.set(record.watchSetId, barrier);
      }),
    ]);
    for (const record of await this.#handoffNotices.restore(noticeRecords)) resume(record);
    this.#trimUndeliverable();
  }

  #nextScheduleDelayMs(): number | undefined {
    const now = Date.now();
    let nextDelay =
      this.#unsaved.size || this.#handoffNotices.needsCheckpoint ? this.#pollIntervalMs : undefined;
    for (const watch of this.#watches) {
      if (watch.state === "undeliverable" || watch.barrier?.initial) continue;
      let delay = this.#pollIntervalMs;
      const held = this.#held(watch);
      if (watch.state === "watching" && !held && (!watch.member || watch.deadline > now)) {
        const pollMs = watch.hostId ? this.#remotePollIntervalMs : this.#pollIntervalMs;
        delay = this.#inFlightTargets.has(targetKey(watch.hostId, watch.threadId))
          ? pollMs
          : Math.max(0, Math.min(watch.nextObserveAt ?? now, watch.deadline) - now);
      }
      if (watch.member && watch.deadline > now) delay = Math.min(delay, watch.deadline - now);
      nextDelay = Math.min(nextDelay ?? Infinity, delay);
    }
    return nextDelay;
  }

  #schedule(delayMs?: number): void {
    if (this.#closed) return;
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
      const scheduledAt = this.#timerFireAt;
      this.#ticking = true;
      this.#nudgePending = false;
      this.#timer = undefined;
      this.#timerFireAt = undefined;
      // A background loop must never take the Host Runtime down with it.
      void this.#tick(scheduledAt)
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

  async #tick(scheduledAt?: number): Promise<void> {
    const now = Date.now();
    if (this.#handoffNotices.needsCheckpoint) {
      const history = await this.#enqueue(() => this.#handoffNotices.retry());
      if (this.#closed) return;
      if (history.length) {
        this.#watches.push(...history);
        this.#trimUndeliverable();
      }
    }
    for (const watch of [...this.#watches]) {
      if (this.#closed) return;
      if (watch.mailDelivered) {
        if (watch.receiptWritePending) await this.#checkpointDeliveredMail(watch);
        if (!watch.receiptWritePending) await this.#finishReceipt(watch);
        continue;
      }
    }
    const observeNow = Math.max(now, scheduledAt ?? now);
    for (const barrier of this.#sets.values()) {
      if (
        !barrier.initial &&
        barrier.record.deliveryState === "watching" &&
        now >= barrier.record.deadline
      ) {
        this.#assess(barrier);
        if (barrier.record.reason) await this.#saveSet(barrier.record).catch(this.#diagnose);
      }
    }
    for (const record of this.#unsaved) await this.#saveSet(record).catch(this.#diagnose);
    const targets = new Map<string, Watch[]>();
    for (const watch of this.#watches) {
      if (
        watch.state !== "watching" ||
        watch.barrier?.initial ||
        this.#held(watch) ||
        (watch.member && now >= watch.deadline)
      )
        continue;
      const key = targetKey(watch.hostId, watch.threadId);
      if (this.#inFlightTargets.has(key)) continue;
      const rows = targets.get(key);
      if (rows) rows.push(watch);
      else targets.set(key, [watch]);
    }
    const local: Promise<unknown>[] = [];
    for (const [key, rows] of targets) {
      const first = rows[0]!;
      if (rows.every((w) => (w.nextObserveAt ?? 0) > observeNow && w.deadline > now)) continue;
      const background = !!first.hostId || rows.some((row) => row.barrier);
      const range = observationRange(rows);
      const probeStatus =
        !first.hostId &&
        !range.watchTurnIds?.length &&
        rows.every((row) => row.needsHistorySync !== true);
      const read = this.#readTarget(
        first.hostId,
        first.threadId,
        range,
        this.#closeAbort.signal,
        probeStatus,
      );
      this.#inFlightTargets.add(key);
      const done = Promise.all(
        rows.map(async (row) => {
          const epoch = row.nudgeEpoch;
          const changed = await this.#observeRow(row, read, this.#closeAbort.signal, !probeStatus);
          if (epoch === row.nudgeEpoch) {
            row.nextObserveAt =
              now + (row.hostId ? this.#remotePollIntervalMs : this.#pollIntervalMs);
          }
          if (background && (changed || row.nudgeEpoch !== epoch)) this.#schedule(0);
        }),
      )
        .catch(this.#diagnose)
        .finally(() => {
          this.#inFlightTargets.delete(key);
          this.#schedule();
        });
      if (!background) local.push(done);
    }
    await Promise.all(local);
    const subscribers = new Set(
      this.#watches
        .filter((watch) => watch.state === "pendingDelivery")
        .map((watch) => watch.notifyThreadId),
    );
    for (const notifyThreadId of subscribers) {
      if (this.#closed) return;
      await this.#deliver(notifyThreadId).catch(this.#diagnose);
    }
  }

  async #readTarget(
    hostId: string | undefined,
    threadId: string,
    range: ReadRange = { view: "result" },
    parentSignal = this.#closeAbort.signal,
    probeStatus = false,
  ): Promise<DelegationThreadSnapshot> {
    while (hostId && this.#remoteReads.size >= MAX_CONCURRENT_REMOTE_READS)
      await raceWithAbort(Promise.race(this.#remoteReads), parentSignal);
    parentSignal.throwIfAborted();
    if (!hostId) {
      return probeStatus
        ? runInOfficialStatusProbe(() => this.#api.read({ threadId, ...range }))
        : this.#api.read({ threadId, ...range });
    }
    const slot = Promise.withResolvers<void>();
    this.#remoteReads.add(slot.promise);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.#remoteReadTimeoutMs).unref();
    const signal = AbortSignal.any([controller.signal, parentSignal]);
    try {
      const options = { timeoutMs: this.#remoteReadTimeoutMs, signal };
      const read = this.#readRemote(hostId, threadId, options, range);
      return await raceWithAbort(read, signal);
    } finally {
      clearTimeout(timer);
      this.#remoteReads.delete(slot.promise);
      slot.resolve();
    }
  }

  async #observeRow(
    watch: Watch,
    read: Promise<DelegationThreadSnapshot>,
    signal = this.#closeAbort.signal,
    fullHistoryRead = false,
  ) {
    const { barrier, member, observationGeneration: generation } = watch;
    const readStartedAt = Date.now(),
      epoch = watch.nudgeEpoch ?? 0;
    const current = () =>
      !signal.aborted &&
      this.#watches.includes(watch) &&
      watch.state === "watching" &&
      !this.#held(watch) &&
      generation === watch.observationGeneration &&
      (!barrier || barrier.record.deliveryState === "watching");
    const allowTimeout = () =>
      !watch.hostId || (readStartedAt >= watch.deadline && epoch === (watch.nudgeEpoch ?? 0));
    let observed;
    let page: DelegationThreadSnapshot | undefined;
    try {
      page = await read;
      if (!current()) return false;
      if (member?.requestedTurnId)
        page = await readMemberTurn(page, member.requestedTurnId, (watch.cursor ??= {}), (range) =>
          this.#readTarget(watch.hostId, watch.threadId, range, signal),
        );
      if (!current()) return false;
      if (
        watch.crossedRestart &&
        member?.requestedTurnId &&
        !page.turn &&
        !page.pendingQuestions?.length
      )
        page = { ...page, status: "interrupted" };
      observed = this.#evaluateSnapshot(watch, page, allowTimeout(), fullHistoryRead);
    } catch (error) {
      if (!current()) return false;
      if (barrier?.initial && ["FORBIDDEN", "UNAUTHORIZED"].includes(errorCode(error) ?? ""))
        throw error;
      if (epoch !== (watch.nudgeEpoch ?? 0)) return false;
      page = undefined;
      observed = this.#evaluateReadError(watch, error, allowTimeout());
    }
    if (barrier && member) {
      if (Date.now() < watch.deadline) {
        if (!observed && !page) return false;
        const state =
          observed?.outcome ??
          (page ? (page.status === "running" ? "running" : "pending") : member.state);
        const changed = member.state !== state || member.label !== (watch.title ?? member.label);
        Object.assign(member, {
          state,
          label: watch.title ?? member.label,
          lastObservedAt: new Date().toISOString(),
          turnId: observed?.turnId ?? page?.turn?.turnId ?? member.requestedTurnId,
          note: observed?.restartNote,
          interactionId: observed?.interactionId,
        });
        if (!changed && !observed) return false;
        if (state === "completed") this.#watches.splice(this.#watches.indexOf(watch), 1);
      }
      this.#assess(barrier);
      if (!barrier.initial) await this.#saveSet(barrier.record);
      return !!observed || !!barrier.record.reason;
    }
    if (observed) {
      Object.assign(watch, observed, {
        state: "pendingDelivery",
        deliveryDeadline: Date.now() + DELIVERY_WINDOW_MS,
      });
      await this.#persist(watch);
    }
    return !!observed;
  }

  #evaluateSnapshot(
    watch: Watch,
    snapshot: DelegationThreadSnapshot,
    allowTimeout: boolean,
    fullHistoryRead = false,
  ):
    | { outcome: ThreadWatchOutcome; turnId?: string; restartNote?: string; interactionId?: string }
    | undefined {
    delete watch.observeGraceUntil;
    delete watch.unreadableSince;
    if (fullHistoryRead) delete watch.needsHistorySync;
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
    return allowTimeout && Date.now() >= watch.deadline ? { outcome: "timedOut" } : undefined;
  }

  #evaluateReadError(
    watch: Watch,
    error: unknown,
    allowTimeout: boolean,
  ):
    | { outcome: ThreadWatchOutcome; turnId?: string; restartNote?: string; interactionId?: string }
    | undefined {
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
    if (client === undefined && !(await this.#subscriberReady(notifyThreadId, pending))) return;
    const eligible = (watch: Watch) =>
      watch.notifyThreadId === notifyThreadId && this.#deliverable(watch);
    pending = this.#expirePending(pending.filter(eligible));
    if (pending.length === 0) return;
    let candidate: PersistedWatch | undefined;
    if (client === undefined && this.#handoffNotices.active.has(notifyThreadId)) {
      candidate = await this.#enqueue(() => this.#handoffNotices.prepare(notifyThreadId));
      // A handback may have moved the batch while its passive notice was being saved.
      pending = this.#expirePending(pending.filter(eligible));
    }
    for (const watch of pending) watch.delivering = true;
    try {
      await Promise.all(pending.map((watch) => this.#persist(watch, !!watch.barrier)));
    } catch (error) {
      for (const w of pending) {
        delete w.delivering;
        if (w.barrier) w.barrier.record.deliveryState = "pendingDelivery";
      }
      throw error;
    }
    const recheck = () => {
      for (const watch of pending) {
        if (!eligible(watch)) {
          delete watch.delivering;
          void this.#persist(watch);
        }
      }
      pending = this.#expirePending(pending.filter(eligible));
    };
    recheck();
    let notice: PersistedWatch | undefined;
    if (pending.length && candidate) {
      const prepared = candidate;
      notice = await this.#enqueue(() =>
        this.#handoffNotices.dispatch(prepared, () =>
          pending.some(
            (watch) => eligible(watch) && Date.now() < (watch.deliveryDeadline ?? Infinity),
          ),
        ),
      );
      recheck();
      if (notice && this.#handoffNotices.active.get(notifyThreadId) !== notice) notice = undefined;
    }
    if (!pending.length) {
      if (notice) {
        const unsent = notice;
        await this.#enqueue(() => this.#handoffNotices.rejected(unsent));
      }
      return;
    }
    const receiver =
      client === undefined
        ? {
            threadId: notifyThreadId,
            batch: pending,
            stillWaiting: () => this.#receiverStillWaiting(notifyThreadId),
          }
        : undefined;
    this.#receiverDelivery = receiver;
    let result: DeliveryResult = { outcome: "rejected" };
    try {
      result = await this.#sendPending(notifyThreadId, client, pending, notice);
    } finally {
      this.#receiverDelivery = undefined;
      if (receiver) this.#suppressedTurns.finish(receiver, result.outcome, result.turnId);
    }
  }

  async #sendPending(
    notifyThreadId: string,
    client: string | undefined,
    pending: Watch[],
    notice: PersistedWatch | undefined,
  ): Promise<DeliveryResult> {
    let turnId: string | undefined;
    try {
      for (const watch of pending) watch.sendStarted = true;
      if (client !== undefined) await this.#deliverToClient(client, pending);
      else {
        const sent = await this.#api.send({
          [AUTOMATIC_THREAD_DELIVERY]: true,
          threadId: notifyThreadId,
          message: deliveryText(notice ? [notice, ...pending] : pending, {
            local: this.#unreadableGraceMs,
            remote: this.#remoteUnreadableGraceMs,
          }),
        });
        turnId = sent.turnId;
      }
    } catch (error) {
      if (client !== undefined) this.#diagnose(error);
      const failure = deliveryFailure(error);
      const message = error instanceof Error ? error.message : String(error);
      if (notice) {
        if (failure === "rejected")
          await this.#enqueue(() => this.#handoffNotices.rejected(notice));
        else if (this.#handoffNotices.active.get(notifyThreadId) === notice) {
          const reason =
            failure === "unknown"
              ? `Delivery outcome unknown; the handback notice may already have reached the Thread (${message})`
              : message;
          this.#watches.push({ ...notice, state: "undeliverable", reason });
          await this.#enqueue(() => this.#handoffNotices.settle(notice, reason)).catch(() => {});
        }
      }
      for (const watch of pending) {
        delete watch.sendStarted;
        // A rejected send is retried and never treated as delivered.
        if (
          (failure !== "rejected" && (client === undefined || watch.barrier)) ||
          Date.now() >= (watch.deliveryDeadline ?? 0)
        ) {
          this.#markUndeliverable(
            watch,
            failure === "unknown"
              ? `Delivery outcome unknown; the notification may already have started a Turn, so it is not retried (${message})`
              : message,
            failure === "unknown" ? "unknown" : "permanent",
          );
        } else {
          delete watch.delivering;
          void this.#persist(watch);
        }
      }
      this.#trimUndeliverable();
      return {
        outcome:
          failure === "rejected" && pending.every((watch) => watch.state === "undeliverable")
            ? "permanent"
            : failure,
      };
    }
    const acknowledgedAt = Date.now();
    for (const watch of pending) {
      // A poll can deliver and remove the single watch before turn/completed is published.
      if (
        client === undefined &&
        !watch.hostId &&
        watch.turnId &&
        (watch.outcome === "completed" || watch.outcome === "failed")
      ) {
        this.#deliveredWatchTurns.add(
          JSON.stringify([watch.threadId, watch.turnId, watch.outcome]),
        );
        if (this.#deliveredWatchTurns.size > MAX_DELIVERED_WATCH_TURNS)
          this.#deliveredWatchTurns.delete(this.#deliveredWatchTurns.values().next().value!);
      }
      if (watch.watchAfterDelivery) {
        watch.mailDelivered = true;
        watch.watchAfterDelivery.deadline = acknowledgedAt + watch.watchAfterDelivery.timeoutMs;
        delete watch.delivering;
        this.#suppressedTurns.finish(watch, "delivered");
        await this.#checkpointDeliveredMail(watch);
        if (!watch.receiptWritePending) await this.#finishReceipt(watch);
      } else this.#remove(watch, "delivered");
    }
    if (notice) await this.#enqueue(() => this.#handoffNotices.settle(notice)).catch(() => {});
    return { outcome: "delivered", turnId };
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
    if (!this.#clientEvents) throw new Error("This Runtime keeps no client events");
    await this.#clientEvents.append(
      client,
      pending.map((watch) =>
        watch.barrier
          ? { type: "watch-all" as const, ...setNotice(watch.barrier.record) }
          : {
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
            },
      ),
    );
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
    await this.#checkLocalReceiver(notifyThreadId);
  }

  async #checkLocalReceiver(notifyThreadId: string) {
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
      nextObserveAt: now + this.#pollIntervalMs,
      nudgeEpoch: 0,
    };
    await this.#add(watch, "Could not persist Thread watch");
    return result;
  }

  async #finishReceipt(mail: Watch) {
    await this.#enqueue(async () => {
      const index = this.#watches.indexOf(mail);
      if (
        index < 0 ||
        (mail.watchAfterDelivery &&
          this.#rebindHolds.has(mail.watchAfterDelivery.notifyThreadId)) ||
        this.#closed
      )
        return;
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
      if (mail.crossedRestart && mail.deliverGraceUntil !== undefined) {
        watch.observeGraceUntil = mail.deliverGraceUntil;
        watch.deliverGraceUntil = mail.deliverGraceUntil;
        watch.crossedRestart = true;
      }
      await this.#store?.save(persisted(watch));
      if (this.#closed) return;
      this.#watches.splice(this.#watches.indexOf(mail), 1, watch);
    }).catch(() => {});
  }

  #watching(threadId: string, notifyThreadId: string, hostId?: string): Watch | undefined {
    const normalizedHostId = normalizeHostId(hostId);
    return this.#watches.find(
      (watch) =>
        watch.state === "watching" &&
        !watch.barrier &&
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

  #markUndeliverable(watch: Watch, reason: string, outcome: "permanent" | "unknown"): void {
    delete watch.delivering;
    watch.state = "undeliverable";
    watch.reason = reason;
    if (watch.barrier && outcome === "unknown")
      watch.barrier.record.deliveryState = "deliveryUnknown";
    void this.#persist(watch);
    this.#suppressedTurns.finish(watch.barrier?.record ?? watch, outcome);
  }

  #expirePending(pending: readonly Watch[]): Watch[] {
    const now = Date.now();
    const active: Watch[] = [];
    let expired = false;
    for (const watch of pending) {
      if (watch.deliveryDeadline !== undefined && now >= watch.deliveryDeadline) {
        this.#markUndeliverable(
          watch,
          "The delivery window ended before the Thread became free",
          "permanent",
        );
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
      !watch.barrier?.rebindPending &&
      (!this.#rebindHolds.has(watch.notifyThreadId) || watch.message !== undefined) &&
      this.#watches.includes(watch) &&
      watch.state === "pendingDelivery" &&
      (!watch.barrier ||
        ["inFlight", "pendingDelivery"].includes(watch.barrier.record.deliveryState)) &&
      !this.#cancelling.has(targetKey(watch.hostId, watch.threadId))
    );
  }

  #persist(watch: Watch, required = false): Promise<void> {
    // An asynchronous observation or delivery may still hold a removed watch.
    if (!this.#watches.includes(watch)) return Promise.resolve();
    if (watch.barrier) {
      const record = watch.barrier.record;
      record.deliveryState = watch.delivering
        ? "inFlight"
        : watch.state === "undeliverable"
          ? record.deliveryState === "deliveryUnknown"
            ? "deliveryUnknown"
            : "undeliverable"
          : "pendingDelivery";
      if (watch.reason) record.deliveryError = watch.reason;
      const saved = this.#saveSet(record);
      return required ? saved : saved.catch(this.#diagnose);
    }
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

  #remove(watch: Watch, outcome: "delivered" | "removed" = "removed"): void {
    this.#suppressedTurns.finish(watch.barrier?.record ?? watch, outcome);
    const index = this.#watches.indexOf(watch);
    if (index >= 0) this.#watches.splice(index, 1);
    if (watch.barrier) {
      watch.barrier.record.deliveryState = "delivered";
      void this.#saveSet(watch.barrier.record).catch(this.#diagnose);
    } else if (watch.handoffNotice && watch.state === "undeliverable") {
      void this.#enqueue(() => this.#handoffNotices.pruneHistory(watch.id)).catch(() => {});
    } else void this.#write((store) => store.remove(watch.id));
  }

  #trimUndeliverable(): void {
    const undeliverable = this.#watches.filter(
      (watch) => !watch.barrier && watch.state === "undeliverable",
    );
    for (const watch of undeliverable.slice(0, -MAX_UNDELIVERABLE_ENTRIES)) this.#remove(watch);
  }
}
