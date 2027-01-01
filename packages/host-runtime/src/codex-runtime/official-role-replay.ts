import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { JsonObject } from "@codexhost/protocol-core";

const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const digest = (text: string) => createHash("sha256").update(text).digest("hex");

export interface RoleInsertion {
  offset: number;
  length: number;
  sha256: string;
  standalone: boolean;
  envelopeSha256?: string | undefined;
}

// Only the Host that changed the outgoing input can create this receipt. Hash the
// entire affected text block so a different message quoting the same Role survives.
export function roleInsertion(sent: string, original?: string, envelope?: string): RoleInsertion {
  const before = original ?? "";
  let offset = 0;
  while (offset < before.length && sent[offset] === before[offset]) offset++;
  return {
    offset,
    length: sent.length - before.length,
    sha256: digest(sent),
    standalone: original === undefined,
    ...(envelope !== undefined ? { envelopeSha256: digest(envelope) } : {}),
  };
}

/** Native history remains untouched. Keep only small, per-Turn receipts outside the rollout. */
export class OfficialRoleReplay {
  readonly #queuedReceipts = new Map<string, RoleInsertion>();
  readonly #queuedSubmissionHashes = new Map<string, Map<string, string>>();
  readonly #queuedConsumedListeners = new Set<
    (threadId: string, sha256: string, envelopeSha256?: string) => void
  >();

  constructor(
    private readonly home: string,
    private readonly diagnose: (error: unknown) => void,
  ) {}

  subscribeQueuedReceiptConsumed(
    listener: (threadId: string, sha256: string, envelopeSha256?: string) => void,
  ): () => void {
    this.#queuedConsumedListeners.add(listener);
    return () => {
      this.#queuedConsumedListeners.delete(listener);
    };
  }

  queuedSubmissionHash(threadId: string, submissionId: string): string | undefined {
    return this.#queuedSubmissionHashes.get(threadId)?.get(submissionId);
  }

  hasQueuedEnvelope(threadId: string, submissionId?: string): boolean {
    const entries = this.#queuedSubmissionHashes.get(threadId);
    if (!entries || entries.size === 0) return false;
    return submissionId !== undefined ? entries.has(submissionId) : true;
  }

  #setSubmissionHash(threadId: string, submissionId: string | undefined, hash?: string): void {
    if (!submissionId) return;
    if (hash === undefined) {
      const entries = this.#queuedSubmissionHashes.get(threadId);
      if (!entries) return;
      entries.delete(submissionId);
      if (entries.size === 0) this.#queuedSubmissionHashes.delete(threadId);
      return;
    }
    let entries = this.#queuedSubmissionHashes.get(threadId);
    if (!entries) {
      entries = new Map();
      this.#queuedSubmissionHashes.set(threadId, entries);
    }
    entries.set(submissionId, hash);
  }

  #clearQueuedSubmissionHash(threadId: string, sha256: string): void {
    const entries = this.#queuedSubmissionHashes.get(threadId);
    if (!entries) return;
    for (const [submissionId, hash] of entries) {
      if (hash === sha256) {
        entries.delete(submissionId);
        break;
      }
    }
    if (entries.size === 0) this.#queuedSubmissionHashes.delete(threadId);
  }

  #notifyQueuedReceiptConsumed(threadId: string, sha256: string, envelopeSha256?: string): void {
    for (const listener of this.#queuedConsumedListeners) {
      try {
        listener(threadId, sha256, envelopeSha256);
      } catch (error) {
        this.diagnose(error);
      }
    }
  }

  #directory(threadId: string) {
    return path.join(this.home, "official-role-replay", digest(threadId));
  }

  #queuedKey(threadId: string, hash: string) {
    return `${threadId}\0${hash}`;
  }

  async forget(threadId: string) {
    const prefix = `${threadId}\0`;
    for (const key of this.#queuedReceipts.keys()) {
      if (key.startsWith(prefix)) this.#queuedReceipts.delete(key);
    }
    this.#queuedSubmissionHashes.delete(threadId);
    await rm(this.#directory(threadId), { recursive: true, force: true }).catch(this.diagnose);
  }

  async save(threadId: string, turnId: string, receipt: RoleInsertion) {
    const directory = this.#directory(threadId);
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, digest(turnId)), JSON.stringify(receipt), {
        mode: 0o600,
      });
    } catch (error) {
      // An accepted native turn must never be reported as failed because local storage failed.
      this.diagnose(error);
    }
  }

  stageQueued(threadId: string, receipt: RoleInsertion): void {
    this.#queuedReceipts.set(this.#queuedKey(threadId, receipt.sha256), receipt);
    if (this.#queuedReceipts.size > 256) {
      const oldest = this.#queuedReceipts.keys().next().value;
      if (oldest !== undefined) this.#queuedReceipts.delete(oldest);
    }
  }

  async saveQueued(threadId: string, receipt: RoleInsertion) {
    this.stageQueued(threadId, receipt);
    const directory = this.#directory(threadId);
    try {
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, `q-${receipt.sha256}`), JSON.stringify(receipt), {
        mode: 0o600,
      });
    } catch (error) {
      this.diagnose(error);
    }
  }

  async #readFile(filePath: string): Promise<RoleInsertion | undefined> {
    try {
      const data = JSON.parse(await readFile(filePath, "utf8"));
      if (
        Number.isSafeInteger(data.offset) &&
        data.offset >= 0 &&
        Number.isSafeInteger(data.length) &&
        data.length > 0 &&
        typeof data.sha256 === "string" &&
        typeof data.standalone === "boolean" &&
        (data.envelopeSha256 === undefined || typeof data.envelopeSha256 === "string")
      )
        return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.diagnose(error);
    }
    return undefined;
  }

  async #read(threadId: string, turnId: string): Promise<RoleInsertion | undefined> {
    return this.#readFile(path.join(this.#directory(threadId), digest(turnId)));
  }

  async #readQueued(threadId: string, hash: string): Promise<RoleInsertion | undefined> {
    const key = this.#queuedKey(threadId, hash);
    const cached = this.#queuedReceipts.get(key);
    if (cached) return cached;
    const loaded = await this.#readFile(path.join(this.#directory(threadId), `q-${hash}`));
    if (loaded) this.#queuedReceipts.set(key, loaded);
    return loaded;
  }

  #applyReceipt(content: unknown[], index: number, part: JsonObject, receipt: RoleInsertion): void {
    if (receipt.standalone) content.splice(index, 1);
    else
      part.text =
        (part.text as string).slice(0, receipt.offset) +
        (part.text as string).slice(receipt.offset + receipt.length);
  }

  async #stripSubmission(
    threadId: string,
    submission: unknown,
    receipt?: RoleInsertion,
  ): Promise<boolean> {
    if (!object(submission) || !Array.isArray(submission.input)) return false;
    const submissionId = typeof submission.id === "string" ? submission.id : undefined;
    const index = submission.input.findIndex((part) => object(part) && part.type === "text");
    const part = submission.input[index];
    if (!object(part) || typeof part.text !== "string" || !part.text.includes("<codexhost_role ")) {
      this.#setSubmissionHash(threadId, submissionId, undefined);
      return false;
    }
    const hash = digest(part.text);
    const matched = receipt?.sha256 === hash ? receipt : await this.#readQueued(threadId, hash);
    if (!matched || hash !== matched.sha256 || matched.offset + matched.length > part.text.length) {
      this.#setSubmissionHash(threadId, submissionId, undefined);
      return false;
    }
    this.#applyReceipt(submission.input, index, part, matched);
    this.#setSubmissionHash(threadId, submissionId, matched.sha256);
    return true;
  }

  // Work on decoded native output only, before the client receives it. A live item
  // can arrive before turn/start returns its ID. Never guess from the XML alone.
  async #item(
    threadId: string,
    turnId: unknown,
    item: unknown,
    pending?: (hash: string) => RoleInsertion | undefined,
    live = false,
  ): Promise<boolean> {
    if (
      typeof turnId !== "string" ||
      !object(item) ||
      item.type !== "userMessage" ||
      !Array.isArray(item.content)
    )
      return false;
    const index = item.content.findIndex((part) => object(part) && part.type === "text");
    const part = item.content[index];
    if (!object(part) || typeof part.text !== "string" || !part.text.includes("<codexhost_role "))
      return false;
    const hash = digest(part.text);
    let receipt = pending?.(hash) ?? (await this.#read(threadId, turnId));
    if (!receipt) {
      const queued = await this.#readQueued(threadId, hash);
      if (queued) {
        receipt = queued;
        await this.save(threadId, turnId, queued);
        if (live) {
          this.#clearQueuedSubmissionHash(threadId, queued.sha256);
          this.#notifyQueuedReceiptConsumed(threadId, queued.sha256, queued.envelopeSha256);
        }
      }
    }
    if (!receipt || hash !== receipt.sha256 || receipt.offset + receipt.length > part.text.length)
      return false;
    this.#applyReceipt(item.content, index, part, receipt);
    return true;
  }

  async #turn(
    threadId: string,
    turn: unknown,
    pending?: (hash: string) => RoleInsertion | undefined,
    live = false,
  ) {
    if (!object(turn) || !Array.isArray(turn.items)) return false;
    const first = turn.items.find((item) => object(item) && item.type === "userMessage");
    return this.#item(threadId, turn.id, first, pending, live);
  }

  async notification(
    method: unknown,
    params: JsonObject,
    pending: (hash: string) => RoleInsertion | undefined,
  ) {
    if (typeof params.threadId !== "string") return false;
    if (method === "item/started" || method === "item/completed")
      return this.#item(params.threadId, params.turnId, params.item, pending, true);
    if (method === "turn/started" || method === "turn/completed")
      return this.#turn(params.threadId, params.turn, pending, true);
    return false;
  }

  async response(
    method: string,
    params: JsonObject,
    response: JsonObject,
    receipt?: RoleInsertion,
  ) {
    const { threadId } = params;
    const { result } = response;
    if (typeof threadId !== "string" || !object(result)) return false;
    if (
      method === "turn/start" &&
      receipt &&
      object(result.turn) &&
      typeof result.turn.id === "string"
    ) {
      await this.save(threadId, result.turn.id, receipt);
      return this.#turn(threadId, result.turn, () => receipt);
    }
    if (method === "thread/queue/add" || method === "thread/queue/update") {
      if (receipt) await this.saveQueued(threadId, receipt);
      return this.#stripSubmission(threadId, result.queuedSubmission, receipt);
    }
    if (method === "thread/queue/delete") {
      if (typeof params.queuedSubmissionId === "string") {
        this.#setSubmissionHash(threadId, params.queuedSubmissionId, undefined);
      }
      return false;
    }
    if (method === "thread/queue/start" && object(result.turn)) {
      if (typeof params.queuedSubmissionId === "string") {
        this.#setSubmissionHash(threadId, params.queuedSubmissionId, undefined);
      }
      return this.#turn(threadId, result.turn);
    }
    if (method === "thread/queue/list" && Array.isArray(result.data)) {
      let changed = false;
      const seenIds = new Set<string>();
      for (const entry of result.data) {
        if (object(entry) && typeof entry.id === "string") seenIds.add(entry.id);
        if (await this.#stripSubmission(threadId, entry)) changed = true;
      }
      if (params.cursor === undefined && !result.nextCursor) {
        const tracked = this.#queuedSubmissionHashes.get(threadId);
        if (tracked) {
          for (const id of [...tracked.keys()]) {
            if (!seenIds.has(id)) tracked.delete(id);
          }
          if (tracked.size === 0) this.#queuedSubmissionHashes.delete(threadId);
        }
      }
      return changed;
    }
    let changed = false;
    if (method === "thread/items/list" && Array.isArray(result.data)) {
      for (const row of result.data) {
        if (object(row) && (await this.#item(threadId, row.turnId, row.item))) changed = true;
      }
    } else {
      const turns =
        method === "thread/turns/list"
          ? result.data
          : (method === "thread/read" ||
                method === "thread/resume" ||
                method === "thread/rollback") &&
              object(result.thread) &&
              result.thread.id === threadId
            ? result.thread.turns
            : undefined;
      if (Array.isArray(turns)) {
        for (const turn of turns) if (await this.#turn(threadId, turn)) changed = true;
      }
    }
    return changed;
  }
}
