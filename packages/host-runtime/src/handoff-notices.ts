import { createHash, randomUUID } from "node:crypto";
import type { DelegationWatchStore, PersistedWatch } from "./delegation-watch-store.js";

type MarkerField = "handoffNoticeReceipt" | "handoffNoticeRetry";
class InvalidNoticeMarker extends Error {}

function markerId(field: MarkerField, key: string): string {
  const prefix = field === "handoffNoticeReceipt" ? "handback-" : "handback-retry-";
  return prefix + createHash("sha256").update(key).digest("hex").slice(0, 48);
}

function operationMarker(record: PersistedWatch, field: MarkerField): PersistedWatch {
  return {
    id: markerId(field, field === "handoffNoticeReceipt" ? record.threadId : record.id),
    threadId: record.threadId,
    notifyThreadId: record.threadId,
    state: "undeliverable",
    registeredAt: record.registeredAt,
    deadline: record.deadline,
    timeoutMs: 0,
    [field]: record.id,
  };
}

/** Called on the watch store's write queue. The latest operation receipt survives payload cleanup. */
export class HandoffNotices {
  readonly active = new Map<string, PersistedWatch>();
  readonly #receipts = new Map<string, PersistedWatch>();
  readonly #settling = new Map<string, PersistedWatch>();
  readonly #unverified = new Map<
    string,
    { notice: PersistedWatch; reset: PersistedWatch | undefined }
  >();

  constructor(
    private readonly store: DelegationWatchStore | undefined,
    private readonly diagnose: (error: unknown) => void,
  ) {}

  get needsCheckpoint(): boolean {
    return this.#settling.size > 0 || this.#unverified.size > 0;
  }

  async #readMarker(
    field: MarkerField,
    source: string,
    adopted?: PersistedWatch,
    operationId?: string,
  ) {
    const id = markerId(field, operationId ?? source);
    const record = this.store?.read ? await this.store.read(id) : adopted;
    if (
      record &&
      (record.id !== id ||
        record.threadId !== source ||
        record.notifyThreadId !== source ||
        record.state !== "undeliverable" ||
        record.handoffNotice ||
        record.message !== undefined ||
        (record.handoffNoticeRetry !== undefined && record.handoffNoticeReceipt !== undefined) ||
        !record[field] ||
        (operationId !== undefined && record[field] !== operationId))
    )
      throw new InvalidNoticeMarker("Invalid handback notice marker");
    return record;
  }

  async #receipt(source: string) {
    const current = await this.#readMarker(
      "handoffNoticeReceipt",
      source,
      this.#receipts.get(source),
    );
    if (current) this.#receipts.set(source, current);
    else this.#receipts.delete(source);
    return current;
  }

  async register(
    source: string,
    target: string,
    operationId: string = randomUUID(),
    beforePublish?: () => void,
  ) {
    beforePublish?.();
    const receipt = await this.#receipt(source);
    if (
      this.active.get(source)?.id === operationId ||
      receipt?.handoffNoticeReceipt === operationId ||
      this.#settling.has(operationId) ||
      this.#unverified.has(operationId)
    )
      return;
    for (const { notice } of this.#unverified.values()) {
      if (notice.threadId === source || notice.threadId === target)
        throw new Error("Cannot replace a handback notice until its delivery records can be read");
    }
    // Do not replace a source's previous receipt until its pending payload is durably retired.
    for (const record of this.#settling.values())
      if (record.threadId === source || record.threadId === target) await this.#checkpoint(record);
    for (const id of [target, source]) {
      const prior = this.active.get(id);
      if (prior) await this.settle(prior, undefined, beforePublish);
    }
    const previous = this.#receipts.get(source);
    // Keep successive operations ordered across a clock adjustment or registrations in the same millisecond.
    const now = Math.max(Date.now(), previous ? Date.parse(previous.registeredAt) + 1 : 0);
    const notice: PersistedWatch = {
      id: operationId,
      threadId: source,
      notifyThreadId: source,
      from: target,
      state: "pendingDelivery",
      registeredAt: new Date(now).toISOString(),
      deadline: now,
      timeoutMs: 0,
      message: `This task was handed back to [the main conversation](thread://${target}). If you are woken again, reply only: Handed back.`,
      handoffNotice: true,
    };
    beforePublish?.();
    await this.store?.save(notice, beforePublish);
    this.active.set(source, notice);
  }

  async prepare(source: string) {
    const notice = this.active.get(source);
    // A retry checkpoint must clear the previous refusal before this notice can join another wake.
    if (!notice || this.#settling.has(notice.id)) return;
    // This checkpoint precedes the batch writes. The notice is still eligible after a restart.
    await this.store?.save({ ...notice });
    return notice;
  }

  async dispatch(notice: PersistedWatch, hasPending: () => boolean) {
    if (this.active.get(notice.threadId) !== notice || !hasPending()) return;
    const stale = new Error("The handback notice batch changed");
    try {
      await this.store?.save({ ...notice, delivering: true }, () => {
        if (!hasPending()) throw stale;
      });
    } catch (error) {
      if (error !== stale) this.diagnose(error);
      return;
    }
    notice.delivering = true;
    return notice;
  }

  async rejected(notice: PersistedWatch) {
    if (this.active.get(notice.threadId) !== notice) return;
    delete notice.delivering;
    try {
      await this.store?.save({ ...notice });
    } catch (error) {
      this.diagnose(error);
      this.#settling.set(notice.id, notice);
      await this.store?.save(operationMarker(notice, "handoffNoticeRetry")).catch(this.diagnose);
    }
  }

  async settle(notice: PersistedWatch, reason?: string, beforePublish?: () => void) {
    if (this.active.get(notice.threadId) !== notice) return;
    const terminal: PersistedWatch = {
      ...notice,
      ...(reason ? { state: "undeliverable", reason } : { mailDelivered: true }),
    };
    delete terminal.delivering;
    if (beforePublish) {
      beforePublish();
      await this.store?.save(terminal, beforePublish);
    }
    this.active.delete(notice.threadId);
    this.#settling.set(notice.id, terminal);
    await this.#checkpoint(terminal, !!beforePublish);
  }

  async pruneHistory(id: string) {
    const record = this.#settling.get(id);
    if (record?.state !== "undeliverable") return this.store?.remove(id);
    // Keep the terminal operation on disk until its refusal marker is gone.
    delete record.message;
    delete record.mailDelivered;
    await this.#checkpoint(record);
  }

  async retry() {
    const history = await this.#checkAdopted();
    for (const record of this.#settling.values())
      await this.#checkpoint(record).catch(this.diagnose);
    return history;
  }

  async #checkpoint(record: PersistedWatch, alreadySaved = false) {
    // Each payload is safe to adopt even if unlink fails and a later receipt replaces this one.
    if (!alreadySaved) await this.store?.save(record);
    if (this.active.get(record.threadId) === record) {
      await this.store?.remove(markerId("handoffNoticeRetry", record.id));
      this.#settling.delete(record.id);
      return;
    }
    const current = await this.#receipt(record.threadId);
    if (!current || current.registeredAt < record.registeredAt) {
      const receipt = operationMarker(record, "handoffNoticeReceipt");
      await this.store?.save(receipt);
      this.#receipts.set(record.threadId, receipt);
    }
    try {
      await this.store?.remove(markerId("handoffNoticeRetry", record.id));
    } catch (error) {
      // The terminal payload remains the durable cleanup work item.
      this.diagnose(error);
      return;
    }
    if (record.mailDelivered || record.message === undefined) {
      try {
        await this.store?.remove(record.id);
      } catch (error) {
        this.diagnose(error);
        if (record.message === undefined) return;
      }
    }
    this.#settling.delete(record.id);
  }

  async restore(records: PersistedWatch[]): Promise<PersistedWatch[]> {
    const resets = new Map<string, PersistedWatch>();
    for (const r of records) {
      if (r.handoffNoticeReceipt) this.#receipts.set(r.threadId, r);
      if (r.handoffNoticeRetry) resets.set(r.handoffNoticeRetry, r);
    }
    for (const notice of records)
      if (notice.handoffNotice)
        this.#unverified.set(notice.id, { notice, reset: resets.get(notice.id) });
    return this.#checkAdopted();
  }

  async #checkAdopted(): Promise<PersistedWatch[]> {
    const history: PersistedWatch[] = [];
    for (const { notice, reset: adoptedReset } of this.#unverified.values()) {
      let uncertain = notice.delivering;
      if (notice.state === "pendingDelivery" && !notice.mailDelivered) {
        try {
          // Other Runtimes can adopt each file independently. Only the payload owner
          // decides whether to send, using current evidence after it gained ownership.
          if ((await this.#receipt(notice.threadId))?.handoffNoticeReceipt === notice.id) {
            delete notice.delivering;
            notice.mailDelivered = true;
          } else {
            const reset = await this.#readMarker(
              "handoffNoticeRetry",
              notice.threadId,
              adoptedReset,
              notice.id,
            );
            if (reset && reset.registeredAt !== notice.registeredAt)
              throw new InvalidNoticeMarker("Mismatched handback notice retry record");
            if (reset) {
              delete notice.delivering;
              this.active.set(notice.threadId, notice);
              this.#settling.set(notice.id, notice);
              this.#unverified.delete(notice.id);
              continue;
            }
          }
        } catch (error) {
          this.diagnose(error);
          if (!(error instanceof InvalidNoticeMarker)) continue;
          uncertain = true;
        }
      }
      this.#unverified.delete(notice.id);
      if (uncertain && !notice.mailDelivered && notice.state !== "undeliverable") {
        notice.state = "undeliverable";
        notice.reason =
          "Delivery outcome unknown; the Host restarted before the handback notice was acknowledged.";
        delete notice.delivering;
      }
      if (
        notice.state === "undeliverable" ||
        notice.mailDelivered ||
        this.#receipts.get(notice.threadId)?.handoffNoticeReceipt === notice.id
      ) {
        if (notice.state === "undeliverable") {
          if (notice.message !== undefined) history.push(notice);
        } else notice.mailDelivered = true;
        this.#settling.set(notice.id, notice);
      } else this.active.set(notice.threadId, notice);
    }
    return history;
  }
}
