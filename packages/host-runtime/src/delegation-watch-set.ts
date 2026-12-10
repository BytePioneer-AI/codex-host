import { randomUUID } from "node:crypto";
import { formatThreadWatchAllNotice, type ThreadWatchAllNotice } from "@codexhost/shared-contracts";
import {
  DEFAULT_WATCH_TIMEOUT_MS,
  DelegationControlError,
  type DelegationThreadSnapshot,
  type ThreadWatchAllInput,
  type WatchSetLookup,
} from "./delegation-types.js";
import type { DelegationWatchSetStore, PersistedWatchSet } from "./delegation-watch-set-store.js";
import {
  evaluateThreadMember,
  memberKey,
  normalizeWatchSetMembers,
  settlement,
  type WatchSetMember,
} from "./delegation-watch-set-observation.js";
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REMOTE_POLL_INTERVAL_MS,
  UNREADABLE_GRACE_MS,
  REMOTE_UNREADABLE_GRACE_MS,
  deliveryFailure,
} from "./delegation-watch.js";
import { originClientName } from "./external-client-origin.js";

export type WatchSetSnapshot = PersistedWatchSet & { completedCount: number };
export type WatchSetListener = (snapshot: WatchSetSnapshot | undefined) => void;
export interface WatchSetHistoryCursor {
  scannedTo?: number;
  turnNumber?: number;
}
type SetOptions = {
  store?: DelegationWatchSetStore;
  read(member: WatchSetMember, cursor?: WatchSetHistoryCursor): Promise<DelegationThreadSnapshot>;
  checkReceiver(id: string): Promise<void>;
  send(id: string, message: string): Promise<unknown>;
  append?(client: string, notice: ThreadWatchAllNotice): Promise<unknown>;
  diagnose?(error: unknown): void;
  pollMs?: number;
  remotePollIntervalMs?: number;
  unreadableGraceMs?: number;
  remoteUnreadableGraceMs?: number;
  retentionMs?: number;
};
export interface RebindWatchSetsInput {
  fromNotifyThreadId: string;
  toNotifyThreadId: string;
  watchSetIds?: string[];
  callerThreadId?: string;
}
interface Observation {
  key: string;
  generation: number;
  member: WatchSetMember;
}
interface Entry {
  history: Map<string, WatchSetHistoryCursor>;
  observations: Map<string, Observation>;
  finalize?: () => Promise<void>;
  record: PersistedWatchSet;
  registering?: "checking" | "rereading";
  reads: Set<string>;
  generations: Map<string, number>;
  listeners: Set<WatchSetListener>;
  expiresAt?: number;
  restoreGraceUntil?: number;
  restoredLocalStates?: Map<string, WatchSetMember["state"]>;
  unreadableSince: Map<string, number>;
  nextRemoteReadAt: Map<string, number>;
  onInitialCancel?: () => void;
}
const deliveryWindow = 6 * 60 * 60_000;
const snapshot = (record: PersistedWatchSet): WatchSetSnapshot =>
  structuredClone({
    ...record,
    completedCount: record.members.filter((member) => member.state === "completed").length,
  });
const roster = (members: WatchSetMember[]) =>
  JSON.stringify(
    members.map((member) => JSON.stringify([memberKey(member), member.requestedTurnId])).sort(),
  );
const forbidden = () =>
  new DelegationControlError("FORBIDDEN", "The watch set is unavailable to this receiver");

function onDeadline(deadline: number, callback: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) callback();
    else timer = setTimeout(schedule, Math.min(remaining, 2_147_483_647)).unref();
  };
  schedule();
  return () => clearTimeout(timer);
}

export class DelegationWatchSetService {
  readonly #sets = new Map<string, Entry>();
  readonly #registering = new Map<string, { roster: string; result: Promise<WatchSetSnapshot> }>();
  readonly #held = new Map<string, number>();
  readonly #ready: Promise<void>;
  #restoring = true;
  readonly #earlyCancels = new Map<string, Set<string | null>>();
  #writes: Promise<unknown> = Promise.resolve();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(private readonly options: SetOptions) {
    this.#ready = this.#restore();
    void this.#ready.catch((error) => {
      this.#restoring = false;
      this.#earlyCancels.clear();
      this.options.diagnose?.(error);
    });
  }
  #entry(record: PersistedWatchSet, registering = false): Entry {
    const entry: Entry = {
      record,
      ...(registering ? { registering: "checking" as const } : {}),
      history: new Map(),
      reads: new Set(),
      observations: new Map(),
      unreadableSince: new Map(),
      nextRemoteReadAt: new Map(),
      generations: new Map(),
      listeners: new Set(),
    };
    this.#sets.set(record.watchSetId, entry);
    return entry;
  }
  async #restore() {
    const records = (await this.options.store?.adopt()) ?? [];
    for (const record of records) {
      if (this.#closed) return;
      const entry = this.#entry(record);
      entry.restoreGraceUntil = Date.now() + 5 * 60_000;
      if (record.deliveryState === "watching") {
        entry.restoredLocalStates = new Map(
          record.members
            .filter((member) => !member.hostId)
            .map((member) => [memberKey(member), member.state]),
        );
      }
      if (record.deliveryState === "inFlight") {
        const unknown = {
          ...record,
          revision: record.revision + 1,
          deliveryState: "deliveryUnknown" as const,
          deliveryError: "Runtime stopped during delivery",
        };
        entry.record = unknown;
        entry.finalize = async () => {
          if (entry.record === unknown) await this.options.store?.save(unknown);
          delete entry.finalize;
        };
        await entry.finalize().catch((error) => this.options.diagnose?.(error));
      }
    }
    while (this.#earlyCancels.size) {
      const pending = [...this.#earlyCancels];
      this.#earlyCancels.clear();
      for (const [key, turns] of pending)
        for (const turnId of turns) await this.#applyCancel(key, turnId);
    }
    this.#restoring = false;
    this.nudge();
  }
  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.#writes.then(fn);
    this.#writes = task.catch(() => undefined);
    return task;
  }
  async #commit(entry: Entry, record: PersistedWatchSet) {
    const next = { ...record, revision: entry.record.revision + 1 };
    if (["delivered", "settled", "revoked"].includes(next.deliveryState)) {
      await this.options.store?.remove(next.watchSetId);
      entry.expiresAt = Date.now() + (this.options.retentionMs ?? 300_000);
    } else await this.options.store?.save(next);
    this.#publish(entry, next);
  }
  #publish(entry: Entry, next: PersistedWatchSet) {
    const changedOwner = next.notifyThreadId !== entry.record.notifyThreadId;
    entry.record = next;
    for (const listener of entry.listeners) {
      try {
        listener(changedOwner ? undefined : snapshot(next));
      } catch (err) {
        this.options.diagnose?.(err);
      }
    }
    if (changedOwner) entry.listeners.clear();
  }
  #owned(input: WatchSetLookup) {
    const entry = this.#sets.get(input.watchSetId);
    if (
      !entry ||
      entry.registering ||
      entry.record.notifyThreadId !== input.notifyThreadId ||
      (entry.expiresAt !== undefined && entry.expiresAt <= Date.now())
    )
      throw forbidden();
    return entry;
  }
  async getWatchSetSnapshot(input: WatchSetLookup) {
    await this.#ready;
    return snapshot(this.#owned(input).record);
  }
  async listWatchSetSnapshots(notifyThreadId: string) {
    await this.#ready;
    return [...this.#sets.values()]
      .filter(
        (entry) =>
          !entry.registering &&
          entry.record.notifyThreadId === notifyThreadId &&
          (entry.expiresAt === undefined || entry.expiresAt > Date.now()),
      )
      .map((entry) => snapshot(entry.record));
  }
  async subscribeWatchSet(input: WatchSetLookup, listener: WatchSetListener) {
    await this.#ready;
    const entry = this.#owned(input);
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }
  async watchAll(input: ThreadWatchAllInput): Promise<WatchSetSnapshot> {
    await this.#ready;
    if (this.#closed) throw new DelegationControlError("INTERNAL_ERROR", "Host Runtime is closing");
    const { requestId, notifyThreadId } = input;
    if (typeof notifyThreadId !== "string" || !notifyThreadId.trim())
      throw new DelegationControlError("INVALID_ARGUMENT", "A receiver is required");
    const timeoutMs = input.timeoutMs === undefined ? DEFAULT_WATCH_TIMEOUT_MS : input.timeoutMs;
    if (
      !Number.isSafeInteger(timeoutMs) ||
      timeoutMs <= 0 ||
      !Number.isSafeInteger(Date.now() + timeoutMs)
    )
      throw new DelegationControlError("INVALID_ARGUMENT", "Invalid timeoutMs");
    if (requestId !== undefined && (typeof requestId !== "string" || !requestId.trim()))
      throw new DelegationControlError("INVALID_ARGUMENT", "Invalid requestId");
    const members = normalizeWatchSetMembers(input);
    const key = JSON.stringify([notifyThreadId, requestId]);
    const signature = roster(members);
    // Reserve the request key in the same queue as receiver migration. Reads run outside it.
    const registration = await this.#serial(async () => {
      if (requestId) {
        const pending = this.#registering.get(key);
        const existing = [...this.#sets.values()].find(
          (entry) =>
            entry.record.notifyThreadId === notifyThreadId &&
            entry.record.requestId === requestId &&
            (entry.expiresAt === undefined || entry.expiresAt > Date.now()),
        );
        if (
          (pending && pending.roster !== signature) ||
          (existing && roster(existing.record.members) !== signature)
        )
          throw new DelegationControlError("CONFLICT", "requestId already names another watch set");
        if (pending) return { result: pending.result };
        if (existing) return { result: Promise.resolve(snapshot(existing.record)) };
      }
      const result = this.#register(input, members, timeoutMs);
      if (requestId) this.#registering.set(key, { roster: signature, result });
      if (requestId)
        void result.finally(() => this.#registering.delete(key)).catch(() => undefined);
      return { result };
    });
    return registration.result;
  }
  async #register(input: ThreadWatchAllInput, members: WatchSetMember[], timeoutMs: number) {
    const record: PersistedWatchSet = {
      watchSetId: randomUUID(),
      notifyThreadId: input.notifyThreadId,
      ...(input.requestId ? { requestId: input.requestId } : {}),
      revision: 1,
      members,
      deadline: Date.now() + timeoutMs,
      deliveryState: "watching",
    };
    const entry = this.#entry(record, true);
    try {
      const checked = await this.#checkRegistration(entry);
      await this.#saveRegistration(entry.record);
      entry.registering = "rereading";
      await this.#rereadRegistration(entry, checked);
      this.nudge();
      return snapshot(entry.record);
    } catch (err) {
      this.#sets.delete(record.watchSetId);
      if (entry.registering === "rereading") await this.options.store?.remove(record.watchSetId);
      throw err;
    }
  }

  async #saveRegistration(record: PersistedWatchSet) {
    const store = this.options.store;
    if (!store) return;
    const expired = Promise.withResolvers<never>();
    const timeout = new DelegationControlError(
      "RUNTIME_UNREACHABLE",
      "Watch set registration save timed out",
      { timedOut: true },
    );
    let publishing = false;
    const beforePublish = () => {
      if (Date.now() >= record.deadline) throw timeout;
      publishing = true;
    };
    const clear = onDeadline(record.deadline, () => expired.reject(timeout));
    try {
      const save = store.save(record, beforePublish);
      try {
        await Promise.race([save, expired.promise]);
        if (!publishing && Date.now() >= record.deadline) throw timeout;
      } catch (error) {
        if (error === timeout) {
          // A store without a publication guard can finish after the caller's deadline.
          void save
            .then(
              () => store.remove(record.watchSetId),
              () => undefined,
            )
            .catch((err) => this.options.diagnose?.(err));
        } else await store.remove(record.watchSetId);
        throw error;
      }
    } finally {
      clear();
    }
  }

  async #checkRegistration(entry: Entry) {
    const { deadline, notifyThreadId, members } = entry.record;
    const expired = Promise.withResolvers<never>();
    const timeout = () =>
      new DelegationControlError("RUNTIME_UNREACHABLE", "Watch set registration checks timed out", {
        timedOut: true,
      });
    const clearDeadline = onDeadline(deadline, () => expired.reject(timeout()));
    try {
      await Promise.race([expired.promise, this.options.checkReceiver(notifyThreadId)]);
      if (Date.now() >= deadline) throw timeout();
      const reads = members.map(async (member) => {
        const key = memberKey(member);
        const generation = entry.generations.get(key) ?? 0;
        const held = this.#held.has(key);
        try {
          const target = await this.#read(entry, member);
          if (!held)
            return {
              key,
              generation,
              member: evaluateThreadMember(member, target, new Date().toISOString()),
            };
        } catch (error) {
          if (
            error instanceof DelegationControlError &&
            ["THREAD_NOT_FOUND", "RUNTIME_UNREACHABLE"].includes(error.code)
          ) {
            if (
              error.code === "RUNTIME_UNREACHABLE" &&
              !held &&
              this.#current(entry, { key, generation })
            )
              entry.unreadableSince.set(key, Date.now());
            return;
          }
          throw error;
        }
      });
      const observations = await Promise.race([expired.promise, Promise.all(reads)]);
      if (Date.now() >= deadline) throw timeout();
      return observations;
    } finally {
      clearDeadline();
    }
  }

  async #rereadRegistration(entry: Entry, checked: readonly (Observation | undefined)[]) {
    const done = Promise.withResolvers<void>();
    const observations = new Map<string, Observation>();
    let outstanding = entry.record.members.length;
    let collecting = true;

    // Recheck generations under the same lock as cancellation before committing a summary.
    const check = () => {
      void this.#serial(async () => {
        if (!collecting) return;
        const fresh = entry.record.members.map((member) => {
          if (member.state === "cancelled") return member;
          const observation = observations.get(memberKey(member));
          if (observation && this.#current(entry, observation)) return observation.member;
        });
        const evidence = entry.record.members.map((member, index) => fresh[index] ?? member);
        const reason = settlement(evidence, entry.record.deadline);
        if (outstanding && !reason) return;
        const members = entry.record.members.map((member, index) => {
          if (fresh[index]) return fresh[index];
          // A failed reread still needs observation even if preflight saw a terminal Turn.
          const observation = checked[index];
          if (!observation || !this.#current(entry, observation)) return member;
          if (!reason && settlement([observation.member], Infinity)) return member;
          return observation.member;
        });
        collecting = false;
        await this.#saveAssessment(entry, members, reason, true);
        delete entry.registering;
        done.resolve();
      }).catch(done.reject);
    };
    entry.onInitialCancel = check;
    const clearDeadline = onDeadline(entry.record.deadline, check);
    try {
      for (const member of entry.record.members) {
        void this.#observe(entry, member).then(
          (item) => {
            if (!collecting) return;
            if (item && Date.now() < entry.record.deadline) observations.set(item.key, item);
            outstanding--;
            check();
          },
          (error) => {
            if (collecting) {
              collecting = false;
              done.reject(error);
            }
          },
        );
      }
      check();
      await done.promise;
    } finally {
      collecting = false;
      clearDeadline();
      delete entry.onInitialCancel;
    }
  }
  #read(entry: Entry, member: WatchSetMember) {
    if (!member.requestedTurnId) return this.options.read(member);
    const key = memberKey(member);
    const cursor = entry.history.get(key) ?? {};
    entry.history.set(key, cursor);
    return this.options.read(member, cursor);
  }
  async #observe(entry: Entry, member: WatchSetMember) {
    const key = memberKey(member),
      generation = entry.generations.get(key) ?? 0;
    if (this.#held.has(key) || member.state === "cancelled") return;
    let observation: WatchSetMember;
    let missingTurn = false;
    const restoredRunning = entry.restoredLocalStates?.get(key) === "running";
    if (member.hostId) entry.nextRemoteReadAt.set(key, Infinity);
    try {
      const target = await this.#read(entry, member);
      if (!this.#current(entry, { key, generation })) return;
      entry.unreadableSince.delete(key);
      observation = evaluateThreadMember(member, target, new Date().toISOString());
      if (restoredRunning && member.requestedTurnId) {
        const id = member.requestedTurnId;
        missingTurn =
          target.turn?.turnId !== id &&
          !target.turns?.some((turn) => turn.turnId === id) &&
          !target.pendingQuestions?.some((question) => question.turnId === id);
      }
    } catch (error) {
      if (
        entry.registering &&
        error instanceof DelegationControlError &&
        (error.code === "FORBIDDEN" || error.code === "UNAUTHORIZED")
      )
        throw error;
      if (!this.#current(entry, { key, generation })) return;
      if (
        entry.restoreGraceUntil !== undefined &&
        Date.now() < entry.restoreGraceUntil &&
        entry.restoredLocalStates?.has(key)
      )
        return;
      const failure = error instanceof DelegationControlError ? error : undefined;
      const missing = failure?.code === "THREAD_NOT_FOUND";
      if (!missing) {
        const now = Date.now();
        const since = entry.unreadableSince.get(key) ?? now;
        entry.unreadableSince.set(key, since);
        const grace = member.hostId
          ? (this.options.remoteUnreadableGraceMs ?? REMOTE_UNREADABLE_GRACE_MS)
          : (this.options.unreadableGraceMs ?? UNREADABLE_GRACE_MS);
        if (now >= entry.record.deadline || now - since < grace) return;
        // A Peer nudge cleared this read's gate. Let the requested reread decide the outcome.
        if (member.hostId && !entry.nextRemoteReadAt.has(key)) return;
      }
      observation = {
        ...member,
        state: missing ? "notFound" : "unreadable",
        lastObservedAt: new Date().toISOString(),
        note: error instanceof Error ? error.message : String(error),
      };
    } finally {
      // A nudge during the read removes the gate and requests another observation.
      if (member.hostId && entry.nextRemoteReadAt.has(key)) {
        entry.nextRemoteReadAt.set(
          key,
          Date.now() + (this.options.remotePollIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS),
        );
      }
    }
    if (
      restoredRunning &&
      (missingTurn ||
        ["completed", "failed", "interrupted", "notFound"].includes(observation.state))
    ) {
      observation = {
        ...observation,
        state: "interrupted",
        ...(missingTurn ? { turnId: member.requestedTurnId } : {}),
        note: missingTurn
          ? `The running Turn ${member.requestedTurnId} was missing from local Thread history after the Host Runtime restarted.`
          : `The Host Runtime restarted while this local Thread was running; its first observation after restart was ${observation.state}.`,
      };
    }
    return { key, generation, member: observation };
  }
  #current(entry: Entry, item: { key: string; generation: number }) {
    return (
      !this.#closed &&
      entry.record.deliveryState === "watching" &&
      !this.#held.has(item.key) &&
      item.generation === (entry.generations.get(item.key) ?? 0)
    );
  }
  async #assess(entry: Entry, members: WatchSetMember[]) {
    const held = members.some((member) => this.#held.has(memberKey(member)));
    await this.#saveAssessment(
      entry,
      members,
      settlement(members, held ? Infinity : entry.record.deadline),
    );
  }
  async #saveAssessment(
    entry: Entry,
    members: WatchSetMember[],
    reason: PersistedWatchSet["reason"],
    initial = false,
  ) {
    await this.#commit(entry, {
      ...entry.record,
      members,
      ...(reason
        ? {
            reason,
            deliveryState: initial ? "settled" : "pendingDelivery",
            deliveryDeadline: Date.now() + deliveryWindow,
          }
        : {}),
    });
    if (reason && !initial) this.nudge();
  }
  #schedule(delay: number) {
    if (this.#closed || this.#restoring || this.#timer || !this.#sets.size) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      this.#tick();
    }, delay);
    this.#timer.unref();
  }
  nudge(threadId?: string, hostId?: string) {
    if (threadId || hostId) {
      let relevant = false;
      for (const entry of this.#sets.values()) {
        if (
          entry.record.deliveryState === "pendingDelivery" &&
          !hostId &&
          entry.record.notifyThreadId === threadId
        )
          relevant = true;
        if (entry.record.deliveryState !== "watching") continue;
        for (const member of entry.record.members) {
          if (member.hostId !== hostId || (threadId && member.threadId !== threadId)) continue;
          if (hostId) entry.nextRemoteReadAt.delete(memberKey(member));
          relevant = true;
        }
      }
      if (!relevant) return;
    }
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#schedule(0);
  }
  #tick() {
    let active = false;
    for (const [id, entry] of this.#sets) {
      if (entry.expiresAt !== undefined && entry.expiresAt <= Date.now()) {
        this.#sets.delete(id);
        continue;
      }
      if (entry.registering) continue;
      if (entry.finalize) {
        active = true;
        void this.#serial(async () => {
          await entry.finalize?.();
        }).catch((err) => this.options.diagnose?.(err));
        continue;
      }
      if (entry.expiresAt !== undefined) active = true;
      if (entry.record.deliveryState === "pendingDelivery") {
        active = true;
        void this.#deliver(entry).catch((error) => this.options.diagnose?.(error));
      } else if (entry.record.deliveryState === "watching") {
        active = true;
        if (
          entry.record.members.some((member) => member.state === "cancelled") ||
          (Date.now() >= entry.record.deadline &&
            !entry.record.members.some((member) => this.#held.has(memberKey(member))))
        ) {
          void this.#serial(async () => {
            if (entry.record.deliveryState === "watching")
              await this.#assess(entry, entry.record.members);
          }).catch((err) => this.options.diagnose?.(err));
          continue;
        }
        for (const member of entry.record.members) {
          const key = memberKey(member);
          if (entry.reads.has(key) || this.#held.has(key) || member.state === "completed") continue;
          if (member.hostId && (entry.nextRemoteReadAt.get(key) ?? 0) > Date.now()) continue;
          entry.reads.add(key);
          void this.#observe(entry, member)
            .then((item) => {
              if (!item || Date.now() >= entry.record.deadline) return;
              const scheduled = entry.observations.size > 0;
              entry.observations.set(key, item);
              if (!scheduled)
                return this.#serial(async () => {
                  const observed = new Map(
                    [...entry.observations].filter(([, update]) => this.#current(entry, update)),
                  );
                  entry.observations.clear();
                  if (observed.size) {
                    await this.#assess(
                      entry,
                      entry.record.members.map(
                        (old) => observed.get(memberKey(old))?.member ?? old,
                      ),
                    );
                    for (const item of observed.values()) {
                      entry.restoredLocalStates?.delete(item.key);
                    }
                  }
                });
            })
            .catch((err) => this.options.diagnose?.(err))
            .finally(() => {
              entry.reads.delete(key);
              if (
                member.hostId &&
                entry.record.deliveryState === "watching" &&
                !entry.nextRemoteReadAt.has(key)
              )
                this.nudge();
            });
        }
      }
    }
    if (active) this.#schedule(this.options.pollMs ?? DEFAULT_POLL_INTERVAL_MS);
  }
  async #deliver(entry: Entry) {
    if (
      entry.restoreGraceUntil !== undefined &&
      Date.now() < Math.min(entry.restoreGraceUntil, entry.record.deliveryDeadline ?? 0) &&
      originClientName(entry.record.notifyThreadId) === undefined
    ) {
      try {
        await this.options.checkReceiver(entry.record.notifyThreadId);
      } catch {
        return;
      }
      delete entry.restoreGraceUntil;
    }
    const sending = await this.#serial(async () => {
      if (
        this.#closed ||
        entry.record.deliveryState !== "pendingDelivery" ||
        entry.record.members.some((member) => this.#held.has(memberKey(member)))
      )
        return;
      if (Date.now() >= (entry.record.deliveryDeadline ?? 0)) {
        await this.#commit(entry, {
          ...entry.record,
          deliveryState: "undeliverable",
          deliveryError: "Delivery window expired",
        });
        return;
      }
      await this.#commit(entry, { ...entry.record, deliveryState: "inFlight" });
      return snapshot(entry.record);
    });
    if (!sending || this.#closed) return;
    const notice: ThreadWatchAllNotice = {
      watchSetId: sending.watchSetId,
      reason: sending.reason!,
      completedCount: sending.completedCount,
      members: sending.members.map(({ requestedTurnId, ...member }) => ({
        ...member,
        ...(!member.turnId && requestedTurnId ? { turnId: requestedTurnId } : {}),
      })),
    };
    let deliveryState: PersistedWatchSet["deliveryState"] = "delivered";
    let deliveryError: string | undefined;
    try {
      const client = originClientName(sending.notifyThreadId);
      if (client === undefined)
        await this.options.send(sending.notifyThreadId, formatThreadWatchAllNotice(notice));
      else if (this.options.append) await this.options.append(client, notice);
      else throw new Error("Client event sink unavailable");
    } catch (err) {
      const failure = deliveryFailure(err);
      if (failure === "rejected") deliveryState = "pendingDelivery";
      else {
        deliveryState = failure === "permanent" ? "undeliverable" : "deliveryUnknown";
        deliveryError = err instanceof Error ? err.message : String(err);
      }
    }
    if (this.#closed) return;
    // Retry the receipt write independently of sending. The durable inFlight marker covers a crash.
    entry.finalize = async () => {
      await this.#commit(entry, {
        ...entry.record,
        deliveryState,
        ...(deliveryError ? { deliveryError } : {}),
      });
      delete entry.finalize;
    };
    try {
      await this.#serial(async () => {
        await entry.finalize?.();
      });
    } finally {
      this.#schedule(this.options.pollMs ?? DEFAULT_POLL_INTERVAL_MS);
    }
  }
  async unwatchAll(input: WatchSetLookup) {
    await this.#ready;
    return this.#serial(async () => {
      const entry = this.#owned(input),
        state = entry.record.deliveryState;
      const removed = ["watching", "pendingDelivery", "deliveryUnknown", "undeliverable"].includes(
        state,
      );
      if (removed) await this.#commit(entry, { ...entry.record, deliveryState: "revoked" });
      return { watchSetId: input.watchSetId, inFlight: state === "inFlight", removed };
    });
  }
  async rebindNotifyThread(input: RebindWatchSetsInput) {
    await this.#ready;
    await this.options.checkReceiver(input.toNotifyThreadId);
    return this.#serial(async () => {
      const entries = input.watchSetIds
        ? [...new Set(input.watchSetIds)].map((watchSetId) =>
            this.#owned({ watchSetId, notifyThreadId: input.fromNotifyThreadId }),
          )
        : [...this.#sets.values()].filter(
            (entry) =>
              !entry.registering && entry.record.notifyThreadId === input.fromNotifyThreadId,
          );
      const movable = entries.filter((entry) =>
        ["watching", "pendingDelivery"].includes(entry.record.deliveryState),
      );
      for (const { record } of movable) {
        if (
          record.members.some(
            (member) => !member.hostId && member.threadId === input.toNotifyThreadId,
          )
        )
          throw new DelegationControlError("INVALID_ARGUMENT", "A Thread cannot watch itself");
        if (
          record.requestId &&
          [...this.#sets.values()].some(
            (entry) =>
              entry !== this.#sets.get(record.watchSetId) &&
              entry.record.notifyThreadId === input.toNotifyThreadId &&
              entry.record.requestId === record.requestId,
          )
        )
          throw new DelegationControlError("CONFLICT", "requestId already belongs to destination");
      }
      const saved: { entry: Entry; next: PersistedWatchSet }[] = [];
      try {
        for (const entry of movable) {
          const next = {
            ...entry.record,
            notifyThreadId: input.toNotifyThreadId,
            revision: entry.record.revision + 1,
          };
          await this.options.store?.save(next);
          saved.push({ entry, next });
        }
      } catch (error) {
        // Readers and listeners still see the original owners until every save succeeds.
        for (const change of saved) {
          try {
            await this.options.store?.save(change.entry.record);
          } catch (rollbackError) {
            this.#publish(change.entry, change.next);
            this.options.diagnose?.(rollbackError);
          }
        }
        throw error;
      }
      for (const { entry, next } of saved) this.#publish(entry, next);
      this.nudge();
      return {
        moved: movable.map((entry) => entry.record.watchSetId),
        inFlight: entries
          .filter((entry) => entry.record.deliveryState === "inFlight")
          .map((entry) => entry.record.watchSetId),
      };
    });
  }
  async holdTarget<T>(
    threadId: string,
    hostId: string | undefined,
    operation: () => Promise<T>,
    cancelled?: (result: T) => { turnId: string | null } | undefined,
  ) {
    const key = memberKey({ threadId, hostId });
    this.#held.set(key, (this.#held.get(key) ?? 0) + 1);
    try {
      for (const entry of this.#sets.values())
        if (
          entry.record.deliveryState === "watching" &&
          entry.record.members.some((member) => memberKey(member) === key)
        )
          entry.generations.set(key, (entry.generations.get(key) ?? 0) + 1);
      const result = await operation(),
        stopped = cancelled?.(result);
      if (stopped) {
        if (this.#restoring) {
          const turns = this.#earlyCancels.get(key) ?? new Set<string | null>();
          turns.add(stopped.turnId);
          this.#earlyCancels.set(key, turns);
        } else await this.#serial(() => this.#applyCancel(key, stopped.turnId));
      }
      return result;
    } finally {
      const count = this.#held.get(key)! - 1;
      if (count) this.#held.set(key, count);
      else this.#held.delete(key);
      this.nudge();
    }
  }
  async #applyCancel(key: string, turnId: string | null) {
    for (const entry of this.#sets.values()) {
      if (entry.record.deliveryState !== "watching") continue;
      const matches = (member: WatchSetMember) =>
        memberKey(member) === key &&
        member.state !== "completed" &&
        (!member.requestedTurnId || member.requestedTurnId === turnId);
      if (!entry.record.members.some(matches)) continue;
      const members = entry.record.members.map((member) =>
        matches(member)
          ? {
              ...member,
              state: "cancelled" as const,
              turnId: turnId ?? member.turnId,
              lastObservedAt: new Date().toISOString(),
            }
          : member,
      );
      try {
        if (entry.registering === "checking") entry.record = { ...entry.record, members };
        else if (entry.registering === "rereading")
          await this.#commit(entry, { ...entry.record, members });
        else await this.#assess(entry, members);
      } catch (error) {
        // The native cancellation has already succeeded. Keep its result for the next write.
        entry.record = { ...entry.record, members };
        this.options.diagnose?.(error);
      }
      entry.onInitialCancel?.();
    }
  }
  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
  }
}
