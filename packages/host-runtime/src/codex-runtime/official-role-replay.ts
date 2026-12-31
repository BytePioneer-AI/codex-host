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
}

// Only the Host that changed the outgoing input can create this receipt. Hash the
// entire affected text block so a different message quoting the same Role survives.
export function roleInsertion(sent: string, original?: string): RoleInsertion {
  const before = original ?? "";
  let offset = 0;
  while (offset < before.length && sent[offset] === before[offset]) offset++;
  return {
    offset,
    length: sent.length - before.length,
    sha256: digest(sent),
    standalone: original === undefined,
  };
}

/** Native history remains untouched. Keep only small, per-Turn receipts outside the rollout. */
export class OfficialRoleReplay {
  constructor(
    private readonly home: string,
    private readonly diagnose: (error: unknown) => void,
  ) {}

  #directory(threadId: string) {
    return path.join(this.home, "official-role-replay", digest(threadId));
  }

  async forget(threadId: string) {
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

  async #read(threadId: string, turnId: string): Promise<RoleInsertion | undefined> {
    try {
      const data = JSON.parse(
        await readFile(path.join(this.#directory(threadId), digest(turnId)), "utf8"),
      );
      if (
        Number.isSafeInteger(data.offset) &&
        data.offset >= 0 &&
        Number.isSafeInteger(data.length) &&
        data.length > 0 &&
        typeof data.standalone === "boolean"
      )
        return data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") this.diagnose(error);
    }
    return undefined;
  }

  // Work on decoded native output only, before the client receives it. A live item
  // can arrive before turn/start returns its ID. Never guess from the XML alone.
  async #item(
    threadId: string,
    turnId: unknown,
    item: unknown,
    pending?: (hash: string) => RoleInsertion | undefined,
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
    const receipt = pending?.(hash) ?? (await this.#read(threadId, turnId));
    if (!receipt || hash !== receipt.sha256 || receipt.offset + receipt.length > part.text.length)
      return false;
    if (receipt.standalone) item.content.splice(index, 1);
    else
      part.text =
        part.text.slice(0, receipt.offset) + part.text.slice(receipt.offset + receipt.length);
    return true;
  }

  async #turn(
    threadId: string,
    turn: unknown,
    pending?: (hash: string) => RoleInsertion | undefined,
  ) {
    if (!object(turn) || !Array.isArray(turn.items)) return false;
    const first = turn.items.find((item) => object(item) && item.type === "userMessage");
    return this.#item(threadId, turn.id, first, pending);
  }

  async notification(
    method: unknown,
    params: JsonObject,
    pending: (hash: string) => RoleInsertion | undefined,
  ) {
    if (typeof params.threadId !== "string") return false;
    if (method === "item/started" || method === "item/completed")
      return this.#item(params.threadId, params.turnId, params.item, pending);
    if (method === "turn/started" || method === "turn/completed")
      return this.#turn(params.threadId, params.turn, pending);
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
