import { createHash, randomUUID } from "node:crypto";
import type { DelegationWatchStore, PersistedWatch } from "./delegation-watch-store.js";

type MarkerField = "handoffNoticeReceipt" | "handoffNoticeRetry";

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

  constructor(
    private readonly store: DelegationWatchStore | undefined,
    private readonly diagnose: (error: unknown) => void,
  ) {}

  get needsCheckpoint(): boolean {
    return this.#settling.size > 0;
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
      throw new Error("Invalid handback notice marker");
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
    const current = await this.#receipt(record.threadId);
    if (!current || current.registeredAt < record.registeredAt) {
      const receipt = operationMarker(record, "handoffNoticeReceipt");
      await this.store?.save(receipt);
      this.#receipts.set(record.threadId, receipt);
    }
    if (record.mailDelivered) await this.store?.remove(record.id).catch(this.diagnose);
    this.#settling.delete(record.id);
  }

  async restore(records: PersistedWatch[]): Promise<PersistedWatch[]> {
    const resets = new Map<string, PersistedWatch>();
    for (const r of records) {
      if (r.handoffNoticeReceipt) this.#receipts.set(r.threadId, r);
      if (r.handoffNoticeRetry) resets.set(r.handoffNoticeRetry, r);
    }
    const history: PersistedWatch[] = [];
    for (const r of records) {
      if (!r.handoffNotice) continue;
      let uncertain = r.delivering;
      if (r.state === "pendingDelivery" && !r.mailDelivered) {
        try {
          // Other Runtimes can adopt each file independently. Only the payload owner
          // decides whether to send, using current evidence after it gained ownership.
          if ((await this.#receipt(r.threadId))?.handoffNoticeReceipt === r.id) {
            delete r.delivering;
            r.mailDelivered = true;
          } else {
            const reset = await this.#readMarker(
              "handoffNoticeRetry",
              r.threadId,
              resets.get(r.id),
              r.id,
            );
            if (reset && reset.registeredAt !== r.registeredAt)
              throw new Error("Mismatched handback notice retry record");
            if (reset) {
              delete r.delivering;
              this.active.set(r.threadId, r);
              this.#settling.set(r.id, r);
              continue;
            }
          }
        } catch (error) {
          this.diagnose(error);
          uncertain = true;
        }
      }
      if (uncertain && !r.mailDelivered && r.state !== "undeliverable") {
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
