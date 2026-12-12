import { createHash, randomUUID } from "node:crypto";
import type { DelegationWatchStore, PersistedWatch } from "./delegation-watch-store.js";

function operationMarker(
  record: PersistedWatch,
  field: "handoffNoticeReceipt" | "handoffNoticeRetry",
): PersistedWatch {
  const receipt = field === "handoffNoticeReceipt";
  const key = receipt ? record.threadId : record.id;
  const prefix = receipt ? "handback-" : "handback-retry-";
  return {
    id: prefix + createHash("sha256").update(key).digest("hex").slice(0, 48),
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

  constructor(
    private readonly store: DelegationWatchStore | undefined,
    private readonly diagnose: (error: unknown) => void,
  ) {}

  get needsCheckpoint(): boolean {
    return this.#settling.size > 0;
  }

  async register(
    source: string,
    target: string,
    operationId: string = randomUUID(),
    beforePublish?: () => void,
  ) {
    beforePublish?.();
    if (
      this.active.get(source)?.id === operationId ||
      this.#receipts.get(source)?.handoffNoticeReceipt === operationId ||
      this.#settling.has(operationId)
    )
      return;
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

  async sending(notice: PersistedWatch, sending: boolean) {
    if (this.active.get(notice.threadId) !== notice) return;
    if (sending) {
      // A later unknown send must never be mistaken for an earlier definite refusal.
      if (this.#settling.has(notice.id)) await this.#checkpoint(notice);
      await this.store?.save({ ...notice, delivering: true });
      notice.delivering = true;
      return;
    }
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

  async retry() {
    for (const record of this.#settling.values())
      await this.#checkpoint(record).catch(this.diagnose);
  }

  async #checkpoint(record: PersistedWatch, alreadySaved = false) {
    // Each payload is safe to adopt even if unlink fails and a later receipt replaces this one.
    if (!alreadySaved) await this.store?.save(record);
    if (this.active.get(record.threadId) === record) {
      await this.store?.remove(operationMarker(record, "handoffNoticeRetry").id);
      this.#settling.delete(record.id);
      return;
    }
    const current = this.#receipts.get(record.threadId);
    if (!current || current.registeredAt < record.registeredAt) {
      const receipt = operationMarker(record, "handoffNoticeReceipt");
      await this.store?.save(receipt);
      this.#receipts.set(record.threadId, receipt);
    }
    if (record.mailDelivered) await this.store?.remove(record.id).catch(this.diagnose);
    this.#settling.delete(record.id);
  }

  restore(records: PersistedWatch[]): PersistedWatch[] {
    for (const r of records) if (r.handoffNoticeReceipt) this.#receipts.set(r.threadId, r);
    const resets = new Set(
      records.flatMap((r) => (r.handoffNoticeRetry ? [r.handoffNoticeRetry] : [])),
    );
    const history: PersistedWatch[] = [];
    for (const r of records) {
      if (!r.handoffNotice) continue;
      if (
        resets.has(r.id) &&
        r.state === "pendingDelivery" &&
        !r.mailDelivered &&
        this.#receipts.get(r.threadId)?.handoffNoticeReceipt !== r.id
      ) {
        delete r.delivering;
        this.active.set(r.threadId, r);
        this.#settling.set(r.id, r);
        continue;
      }
      if (r.delivering && !r.mailDelivered && r.state !== "undeliverable") {
        r.state = "undeliverable";
        r.reason =
          "Delivery outcome unknown; the Host restarted before the handback notice was acknowledged.";
        delete r.delivering;
      }
      if (
        r.state === "undeliverable" ||
        r.mailDelivered ||
        this.#receipts.get(r.threadId)?.handoffNoticeReceipt === r.id
      ) {
        if (r.state === "undeliverable") history.push(r);
        else r.mailDelivered = true;
        if (r.mailDelivered || this.#receipts.get(r.threadId)?.handoffNoticeReceipt !== r.id)
          this.#settling.set(r.id, r);
      } else this.active.set(r.threadId, r);
    }
    return history;
  }
}
