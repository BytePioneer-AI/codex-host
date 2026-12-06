import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import path from "node:path";

import {
  groupMessageSchema,
  groupRoomIdSchema,
  groupRoomSchema,
  normalizeGroupRoomMaxAgentHops,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";

export interface ReadGroupMessagesOptions {
  fromSeq?: number;
  toSeq?: number;
  beforeSeq?: number;
  limit?: number;
}

interface FileSignature {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly ino: bigint;
}

interface CachedRoom {
  readonly sig: FileSignature;
  readonly room: GroupRoom;
}

interface CachedMessageLog {
  sig: FileSignature;
  readonly messages: GroupMessage[];
  endsWithNewline: boolean;
}

const MAX_CACHED_ROOMS = 256;
const MAX_CACHED_MESSAGE_ROOMS = 64;
const MAX_CACHED_TOTAL_MESSAGES = 25_000;
const MAX_SINGLE_ROOM_CACHED_MESSAGES = 100_000;

function toFileSignature(stats: BigIntStats): FileSignature {
  return {
    size: stats.size,
    mtimeNs: stats.mtimeNs,
    ctimeNs: stats.ctimeNs,
    ino: stats.ino,
  };
}

function sameFileSignature(a: FileSignature, b: FileSignature): boolean {
  return a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs && a.ino === b.ino;
}

async function statSignature(file: string): Promise<FileSignature | null> {
  try {
    return toFileSignature(await stat(file, { bigint: true }));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function readTextWithSignature(
  file: string,
): Promise<{ readonly text: string; readonly sig: FileSignature } | null> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const [stats, text] = await Promise.all([
      handle.stat({ bigint: true }),
      handle.readFile("utf8"),
    ]);
    return { text, sig: toFileSignature(stats) };
  } finally {
    await handle.close();
  }
}

async function readText(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

async function atomicWrite(file: string, text: string): Promise<void> {
  const temp = `${file}.tmp-${randomUUID()}`;
  const handle = await open(temp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function lowerBoundSeq(messages: readonly GroupMessage[], fromSeq: number): number {
  let low = 0;
  let high = messages.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (messages[mid]!.seq < fromSeq) low = mid + 1;
    else high = mid;
  }
  return low;
}

function upperBoundSeq(
  messages: readonly GroupMessage[],
  toSeq: number,
  beforeSeq: number,
): number {
  let low = 0;
  let high = messages.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const seq = messages[mid]!.seq;
    if (seq <= toSeq && seq < beforeSeq) low = mid + 1;
    else high = mid;
  }
  return low;
}

/** Group Room files are independent of native Thread records. MappingStore serializes writes. */
export class GroupRooms {
  readonly #roomCache = new Map<string, CachedRoom>();
  readonly #messageCache = new Map<string, CachedMessageLog>();
  #cachedMessageCount = 0;

  constructor(
    private readonly directory: string,
    private readonly diagnose?: (message: string) => void,
  ) {}

  async initialize(): Promise<void> {
    await mkdir(this.directory, { recursive: true });
    await Promise.all(
      (await readdir(this.directory))
        .filter((name) => name.includes(".tmp-"))
        .map((name) => rm(path.join(this.directory, name), { force: true })),
    );
  }

  async list(): Promise<GroupRoom[]> {
    const names = await readdir(this.directory);
    const ids = names
      .filter((name) => name.endsWith(".json"))
      .map((name) => name.slice(0, -".json".length))
      .filter((id) => groupRoomIdSchema.safeParse(id).success);
    const rooms = (await Promise.all(ids.map((id) => this.get(id)))).filter(
      (room) => room !== null,
    );
    return rooms.sort(
      (a, b) =>
        Date.parse(b.updatedAt) - Date.parse(a.updatedAt) || a.roomId.localeCompare(b.roomId),
    );
  }

  async get(roomId: string): Promise<GroupRoom | null> {
    const room = await this.getCachedRoom(roomId);
    return room === null ? null : structuredClone(room);
  }

  async save(room: GroupRoom): Promise<GroupRoom> {
    const parsed = normalizeGroupRoomMaxAgentHops(groupRoomSchema.parse(room));
    const file = this.roomFile(parsed.roomId);
    await atomicWrite(file, `${JSON.stringify(parsed, null, 2)}\n`);
    const sig = await statSignature(file);
    if (sig !== null) {
      this.storeRoomCache(parsed.roomId, sig, structuredClone(parsed));
    } else {
      this.#roomCache.delete(parsed.roomId);
    }
    return parsed;
  }

  async delete(roomId: string): Promise<boolean> {
    const file = this.roomFile(roomId);
    const deleted = await unlink(file).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return false;
        throw error;
      },
    );
    await rm(this.messageFile(roomId), { force: true });
    await rm(this.memoryFile(roomId), { force: true });
    this.#roomCache.delete(roomId);
    this.evictMessageCache(roomId);
    return deleted;
  }

  async readMemory(roomId: string): Promise<string> {
    return (await readText(this.memoryFile(roomId))) ?? "";
  }

  async writeMemory(roomId: string, content: string): Promise<string> {
    if ((await this.getCachedRoom(roomId)) === null) {
      throw new Error(`Group Room not found: ${roomId}`);
    }
    const file = this.memoryFile(roomId);
    if (content.length === 0) {
      await rm(file, { force: true });
      return "";
    }
    await atomicWrite(file, content);
    return content;
  }

  async appendMessage(message: GroupMessage): Promise<GroupMessage> {
    const parsed = groupMessageSchema.parse(message);
    const { roomId, seq } = parsed;
    if ((await this.getCachedRoom(roomId)) === null) {
      throw new Error(`Group Room not found: ${roomId}`);
    }
    const file = this.messageFile(roomId);
    const log = await this.loadMessageLog(roomId, file);
    const last = log.messages.at(-1);
    if (last && seq <= last.seq)
      throw new Error(`Group message seq must be greater than ${last.seq}`);

    const separator = log.hasFile && !log.endsWithNewline ? "\n" : "";
    const line = `${separator}${JSON.stringify(parsed)}\n`;
    const handle = await open(file, "a", 0o600);
    let nextSig: FileSignature;
    try {
      await handle.writeFile(line, "utf8");
      await handle.sync();
      nextSig = toFileSignature(await handle.stat({ bigint: true }));
    } catch (error) {
      this.evictMessageCache(roomId);
      throw error;
    } finally {
      await handle.close();
    }

    const cached = this.#messageCache.get(roomId);
    if (cached !== undefined) {
      cached.messages.push(parsed);
      cached.sig = nextSig;
      cached.endsWithNewline = true;
      this.#cachedMessageCount += 1;
      this.touchMessageCache(roomId, cached);
      this.enforceMessageCacheBudget(roomId);
    } else if (log.messages.length + 1 <= MAX_SINGLE_ROOM_CACHED_MESSAGES) {
      const nextMessages = [...log.messages, parsed];
      this.storeMessageCache(roomId, {
        sig: nextSig,
        messages: nextMessages,
        endsWithNewline: true,
      });
    }
    return parsed;
  }

  async readMessages(
    roomId: string,
    { fromSeq = 1, toSeq = Infinity, beforeSeq = Infinity, limit }: ReadGroupMessagesOptions = {},
  ): Promise<{ messages: GroupMessage[]; hasMore: boolean }> {
    const file = this.messageFile(roomId);
    const { messages } = await this.loadMessageLog(roomId, file);
    if (messages.length === 0) return { messages: [], hasMore: false };
    const start = lowerBoundSeq(messages, fromSeq);
    const end = upperBoundSeq(messages, toSeq, beforeSeq);
    if (start >= end) return { messages: [], hasMore: false };
    const count = end - start;
    if (limit !== undefined && count > limit) {
      const clampedLimit = Math.max(0, limit);
      return { messages: messages.slice(end - clampedLimit, end), hasMore: true };
    }
    return { messages: messages.slice(start, end), hasMore: false };
  }

  private async getCachedRoom(roomId: string): Promise<GroupRoom | null> {
    const file = this.roomFile(roomId);
    const sig = await statSignature(file);
    if (sig === null) {
      this.#roomCache.delete(roomId);
      return null;
    }
    const cached = this.#roomCache.get(roomId);
    if (cached !== undefined && sameFileSignature(cached.sig, sig)) {
      this.#roomCache.delete(roomId);
      this.#roomCache.set(roomId, cached);
      return cached.room;
    }
    const loaded = await readTextWithSignature(file);
    if (loaded === null) {
      this.#roomCache.delete(roomId);
      return null;
    }
    try {
      const room = normalizeGroupRoomMaxAgentHops(groupRoomSchema.parse(JSON.parse(loaded.text)));
      if (room.roomId !== roomId) throw new Error("Room ID does not match filename");
      this.storeRoomCache(roomId, loaded.sig, room);
      return room;
    } catch (error) {
      this.#roomCache.delete(roomId);
      this.diagnose?.(`${file}: ${String(error)}`);
      return null;
    }
  }

  private storeRoomCache(roomId: string, sig: FileSignature, room: GroupRoom): void {
    this.#roomCache.delete(roomId);
    this.#roomCache.set(roomId, { sig, room });
    while (this.#roomCache.size > MAX_CACHED_ROOMS) {
      const oldest = this.#roomCache.keys().next().value;
      if (oldest === undefined) break;
      this.#roomCache.delete(oldest);
    }
  }

  private async loadMessageLog(
    roomId: string,
    file: string,
  ): Promise<{
    readonly hasFile: boolean;
    readonly messages: readonly GroupMessage[];
    readonly endsWithNewline: boolean;
  }> {
    const sig = await statSignature(file);
    if (sig === null) {
      this.evictMessageCache(roomId);
      return { hasFile: false, messages: [], endsWithNewline: true };
    }
    const cached = this.#messageCache.get(roomId);
    if (cached !== undefined && sameFileSignature(cached.sig, sig)) {
      this.touchMessageCache(roomId, cached);
      return { hasFile: true, messages: cached.messages, endsWithNewline: cached.endsWithNewline };
    }
    const loaded = await readTextWithSignature(file);
    if (loaded === null) {
      this.evictMessageCache(roomId);
      return { hasFile: false, messages: [], endsWithNewline: true };
    }
    const messages = this.parseMessages(roomId, file, loaded.text);
    const endsWithNewline = loaded.text.length === 0 || loaded.text.endsWith("\n");
    if (messages.length <= MAX_SINGLE_ROOM_CACHED_MESSAGES) {
      this.storeMessageCache(roomId, {
        sig: loaded.sig,
        messages,
        endsWithNewline,
      });
    } else {
      this.evictMessageCache(roomId);
    }
    return { hasFile: true, messages, endsWithNewline };
  }

  private touchMessageCache(roomId: string, entry: CachedMessageLog): void {
    this.#messageCache.delete(roomId);
    this.#messageCache.set(roomId, entry);
  }

  private storeMessageCache(roomId: string, entry: CachedMessageLog): void {
    this.evictMessageCache(roomId);
    this.#messageCache.set(roomId, entry);
    this.#cachedMessageCount += entry.messages.length;
    this.enforceMessageCacheBudget(roomId);
  }

  private evictMessageCache(roomId: string): void {
    const existing = this.#messageCache.get(roomId);
    if (existing === undefined) return;
    this.#messageCache.delete(roomId);
    this.#cachedMessageCount -= existing.messages.length;
  }

  private enforceMessageCacheBudget(keepRoomId: string): void {
    for (const key of this.#messageCache.keys()) {
      if (
        this.#messageCache.size <= MAX_CACHED_MESSAGE_ROOMS &&
        this.#cachedMessageCount <= MAX_CACHED_TOTAL_MESSAGES
      ) {
        break;
      }
      if (key === keepRoomId) continue;
      this.evictMessageCache(key);
    }
  }

  private parseMessages(roomId: string, file: string, text: string): GroupMessage[] {
    const messages: GroupMessage[] = [];
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    for (const [index, line] of lines.entries()) {
      try {
        const message = groupMessageSchema.parse(JSON.parse(line));
        if (message.roomId !== roomId) throw new Error("Message room ID does not match filename");
        const last = messages.at(-1);
        if (last && message.seq <= last.seq) throw new Error("Message seq is not increasing");
        messages.push(message);
      } catch (error) {
        this.diagnose?.(`${file}:${index + 1}: ${String(error)}`);
      }
    }
    return messages;
  }

  private roomFile(roomId: string): string {
    return path.join(this.directory, `${groupRoomIdSchema.parse(roomId)}.json`);
  }

  private messageFile(roomId: string): string {
    return path.join(this.directory, `${groupRoomIdSchema.parse(roomId)}.messages.jsonl`);
  }

  private memoryFile(roomId: string): string {
    return path.join(this.directory, `${groupRoomIdSchema.parse(roomId)}.memory.md`);
  }
}
