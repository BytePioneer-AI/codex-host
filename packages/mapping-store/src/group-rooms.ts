import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { mkdir, open, readFile, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import path from "node:path";

import { z } from "zod";
import {
  GROUP_MEMORY_HISTORY_MAX_ENTRIES,
  groupMemoryHistoryEntrySchema,
  groupMemoryHistorySummarySchema,
  groupMemorySnapshotSchema,
  groupMemoryStoreStateSchema,
  groupMessageSchema,
  groupRoomIdSchema,
  groupRoomSchema,
  normalizeGroupRoomMaxAgentHops,
  type GroupMemoryHistoryEntry,
  type GroupMemoryHistorySummary,
  type GroupMemorySnapshot,
  type GroupMemoryStoreState,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";

export const groupMemoryRollbackIntentSchema = z.object({
  restoredFromVersion: z.int().nonnegative(),
  targetVersion: z.int().nonnegative(),
  notes: z.string(),
  itemsState: groupMemoryStoreStateSchema,
  notesSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  itemsSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  quarantineCorruptItems: z.boolean().optional(),
  createdAt: z.iso.datetime(),
});

export type GroupMemoryRollbackIntent = z.infer<typeof groupMemoryRollbackIntentSchema>;

export class GroupMemoryItemsCorruptError extends Error {
  readonly code = "GROUP_MEMORY_ITEMS_CORRUPT";

  constructor(
    readonly filePath: string,
    cause: unknown,
  ) {
    super(
      `Corrupt group memory items file (${filePath}): ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "GroupMemoryItemsCorruptError";
  }
}

export interface ReadGroupMessagesOptions {
  fromSeq?: number;
  toSeq?: number;
  beforeSeq?: number;
  limit?: number;
}

export interface GroupRoomsCacheOptions {
  maxCachedRooms?: number;
  maxCachedMessageRooms?: number;
  maxCachedTotalMessages?: number;
}

interface FileSignature {
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly ino: bigint;
}

interface WrittenFileIdentity {
  readonly size: bigint;
  readonly mtimeNs: bigint;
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

const DEFAULT_MAX_CACHED_ROOMS = 256;
const DEFAULT_MAX_CACHED_MESSAGE_ROOMS = 64;
const DEFAULT_MAX_CACHED_TOTAL_MESSAGES = 25_000;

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
): Promise<{ readonly text: string; readonly sig: FileSignature | null } | null> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  try {
    const before = toFileSignature(await handle.stat({ bigint: true }));
    const text = await handle.readFile("utf8");
    const after = toFileSignature(await handle.stat({ bigint: true }));
    return { text, sig: sameFileSignature(before, after) ? after : null };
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

async function atomicWrite(file: string, text: string): Promise<WrittenFileIdentity> {
  const temp = `${file}.tmp-${randomUUID()}`;
  const handle = await open(temp, "wx", 0o600);
  try {
    let written: WrittenFileIdentity;
    try {
      await handle.writeFile(text, "utf8");
      await handle.sync();
      const stats = await handle.stat({ bigint: true });
      written = { size: stats.size, mtimeNs: stats.mtimeNs, ino: stats.ino };
    } finally {
      await handle.close();
    }
    await rename(temp, file);
    return written;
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
  readonly #maxCachedRooms: number;
  readonly #maxCachedMessageRooms: number;
  readonly #maxCachedTotalMessages: number;
  #cachedMessageCount = 0;

  constructor(
    private readonly directory: string,
    private readonly diagnose?: (message: string) => void,
    cacheOptions?: GroupRoomsCacheOptions,
  ) {
    this.#maxCachedRooms = Math.max(0, cacheOptions?.maxCachedRooms ?? DEFAULT_MAX_CACHED_ROOMS);
    this.#maxCachedMessageRooms = Math.max(
      0,
      cacheOptions?.maxCachedMessageRooms ?? DEFAULT_MAX_CACHED_MESSAGE_ROOMS,
    );
    this.#maxCachedTotalMessages = Math.max(
      0,
      cacheOptions?.maxCachedTotalMessages ?? DEFAULT_MAX_CACHED_TOTAL_MESSAGES,
    );
  }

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
    const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
    const canonical = JSON.parse(serialized) as GroupRoom;
    const file = this.roomFile(canonical.roomId);
    const written = await atomicWrite(file, serialized);
    const sig = await statSignature(file);
    if (
      sig !== null &&
      sig.ino !== 0n &&
      sig.ino === written.ino &&
      sig.size === written.size &&
      sig.mtimeNs === written.mtimeNs
    ) {
      this.storeRoomCache(canonical.roomId, sig, structuredClone(canonical));
    } else {
      this.#roomCache.delete(canonical.roomId);
    }
    return canonical;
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
    await rm(this.memoryItemsFile(roomId), { force: true });
    await rm(this.memoryHistoryFile(roomId), { force: true });
    await rm(this.memorySnapshotsDir(roomId), { recursive: true, force: true });
    await rm(this.memoryRollbackIntentFile(roomId), { force: true });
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

  async readMemoryItems(roomId: string): Promise<GroupMemoryStoreState | null> {
    const file = this.memoryItemsFile(roomId);
    const raw = await readText(file);
    if (raw === null) return null;
    try {
      return groupMemoryStoreStateSchema.parse(JSON.parse(raw));
    } catch (error) {
      this.diagnose?.(`${file}: ${String(error)}`);
      throw new GroupMemoryItemsCorruptError(file, error);
    }
  }

  async quarantineCorruptMemoryItems(roomId: string): Promise<string | null> {
    const file = this.memoryItemsFile(roomId);
    const stamp = new Date().toISOString().replaceAll(":", "-").replaceAll(".", "-");
    const backup = path.join(
      this.directory,
      `${groupRoomIdSchema.parse(roomId)}.memory-items.corrupt-${stamp}-${randomUUID().slice(0, 8)}.json`,
    );
    try {
      await rename(file, backup);
      return backup;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async writeMemoryItems(
    roomId: string,
    state: GroupMemoryStoreState | null,
  ): Promise<GroupMemoryStoreState | null> {
    if ((await this.getCachedRoom(roomId)) === null) {
      throw new Error(`Group Room not found: ${roomId}`);
    }
    const file = this.memoryItemsFile(roomId);
    if (state === null) {
      await rm(file, { force: true });
      return null;
    }
    const parsed = groupMemoryStoreStateSchema.parse(state);
    const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
    await atomicWrite(file, serialized);
    return JSON.parse(serialized) as GroupMemoryStoreState;
  }

  async readMemoryHistorySummaries(
    roomId: string,
    limit?: number,
  ): Promise<GroupMemoryHistorySummary[]> {
    const file = this.memoryHistoryFile(roomId);
    const raw = await readText(file);
    if (raw === null) return [];
    const entries: GroupMemoryHistorySummary[] = [];
    const lines = raw.split("\n");
    if (lines.at(-1) === "") lines.pop();
    for (const [index, line] of lines.entries()) {
      if (!line.trim()) continue;
      try {
        const parsedJson: unknown = JSON.parse(line);
        entries.push(groupMemoryHistorySummarySchema.parse(parsedJson));
      } catch (error) {
        this.diagnose?.(`${file}:${index + 1}: ${String(error)}`);
      }
    }
    if (limit !== undefined && entries.length > limit) {
      return entries.slice(entries.length - Math.max(0, limit));
    }
    return entries;
  }

  async readMemoryHistorySnapshot(
    roomId: string,
    version: number,
  ): Promise<GroupMemorySnapshot | null> {
    const snapshotFile = this.memorySnapshotFile(roomId, version);
    try {
      const rawSnapshot = await readText(snapshotFile);
      if (rawSnapshot !== null) {
        return groupMemorySnapshotSchema.parse(JSON.parse(rawSnapshot));
      }
    } catch (error) {
      // Log and fall through to check for a valid legacy inline snapshot in `.memory-history.jsonl`.
      this.diagnose?.(`${snapshotFile}: ${String(error)}`);
    }
    // Backward compatibility: fall back to legacy inline snapshots stored inside .memory-history.jsonl.
    const file = this.memoryHistoryFile(roomId);
    const rawLog = await readText(file);
    if (rawLog === null) return null;
    const lines = rawLog.split("\n");
    if (lines.at(-1) === "") lines.pop();
    for (let index = lines.length - 1; index >= 0; index--) {
      const line = lines[index];
      if (!line?.trim()) continue;
      try {
        const entry = groupMemoryHistoryEntrySchema.parse(JSON.parse(line));
        if (entry.version === version) return entry.snapshot;
      } catch {
        continue;
      }
    }
    return null;
  }

  async readMemoryHistory(roomId: string, limit?: number): Promise<GroupMemoryHistoryEntry[]> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const summaries = await this.readMemoryHistorySummaries(roomId, limit);
      const entries: GroupMemoryHistoryEntry[] = [];
      let missedSnapshot = false;
      for (const summary of summaries) {
        const snapshot = await this.readMemoryHistorySnapshot(roomId, summary.version);
        if (snapshot === null) {
          missedSnapshot = true;
          break;
        }
        entries.push({ ...summary, snapshot });
      }
      if (!missedSnapshot) return entries;
    }
    const summaries = await this.readMemoryHistorySummaries(roomId, limit);
    const entries: GroupMemoryHistoryEntry[] = [];
    for (const summary of summaries) {
      const snapshot = await this.readMemoryHistorySnapshot(roomId, summary.version);
      if (snapshot === null) continue;
      entries.push({ ...summary, snapshot });
    }
    return entries;
  }

  async appendMemoryHistory(
    roomId: string,
    entry: GroupMemoryHistoryEntry,
  ): Promise<GroupMemoryHistoryEntry> {
    if ((await this.getCachedRoom(roomId)) === null) {
      throw new Error(`Group Room not found: ${roomId}`);
    }
    const parsed = groupMemoryHistoryEntrySchema.parse(entry);
    const canonical = JSON.parse(JSON.stringify(parsed)) as GroupMemoryHistoryEntry;
    const { snapshot, ...summary } = canonical;

    const snapshotsDir = this.memorySnapshotsDir(roomId);
    await mkdir(snapshotsDir, { recursive: true });
    await atomicWrite(
      this.memorySnapshotFile(roomId, canonical.version),
      `${JSON.stringify(snapshot)}\n`,
    );

    // Parse existing history lines while capturing any legacy inline snapshots so rewriting the
    // index to summary-only lines never drops pre-existing inline snapshots.
    const historyFile = this.memoryHistoryFile(roomId);
    const rawHistory = await readText(historyFile);
    const existingRecords: Array<{
      summary: GroupMemoryHistorySummary;
      inlineSnapshot?: GroupMemorySnapshot;
    }> = [];
    if (rawHistory !== null) {
      const lines = rawHistory.split("\n");
      if (lines.at(-1) === "") lines.pop();
      for (const [index, line] of lines.entries()) {
        if (!line.trim()) continue;
        try {
          const parsedJson: unknown = JSON.parse(line);
          const summaryParsed = groupMemoryHistorySummarySchema.parse(parsedJson);
          let inlineSnapshot: GroupMemorySnapshot | undefined;
          if (
            typeof parsedJson === "object" &&
            parsedJson !== null &&
            "snapshot" in parsedJson &&
            (parsedJson as { snapshot?: unknown }).snapshot !== undefined
          ) {
            const full = groupMemoryHistoryEntrySchema.safeParse(parsedJson);
            if (full.success) inlineSnapshot = full.data.snapshot;
          }
          existingRecords.push({
            summary: summaryParsed,
            ...(inlineSnapshot !== undefined ? { inlineSnapshot } : {}),
          });
        } catch (error) {
          this.diagnose?.(`${historyFile}:${index + 1}: ${String(error)}`);
        }
      }
    }

    const next = [...existingRecords, { summary }];
    const evictedCount = Math.max(0, next.length - GROUP_MEMORY_HISTORY_MAX_ENTRIES);
    const evicted = evictedCount > 0 ? next.slice(0, evictedCount) : [];
    const trimmed = evictedCount > 0 ? next.slice(evictedCount) : next;

    // Migrate any retained legacy inline snapshot unless a valid standalone snapshot file already
    // exists on disk; if a standalone file is corrupt or unreadable, repair it or keep the inline
    // snapshot in the index so appending newer history never stalls or drops legacy snapshots.
    const indexLines: string[] = [];
    for (const record of trimmed) {
      if (!record.inlineSnapshot) {
        indexLines.push(JSON.stringify(record.summary));
        continue;
      }
      const standaloneFile = this.memorySnapshotFile(roomId, record.summary.version);
      let standaloneValid = false;
      try {
        const rawStandalone = await readText(standaloneFile);
        if (rawStandalone !== null) {
          groupMemorySnapshotSchema.parse(JSON.parse(rawStandalone));
          standaloneValid = true;
        }
      } catch (error) {
        this.diagnose?.(`${standaloneFile}: ${String(error)}`);
      }
      if (standaloneValid) {
        indexLines.push(JSON.stringify(record.summary));
        continue;
      }
      try {
        await atomicWrite(standaloneFile, `${JSON.stringify(record.inlineSnapshot)}\n`);
        indexLines.push(JSON.stringify(record.summary));
      } catch (error) {
        this.diagnose?.(`${standaloneFile}: ${String(error)}`);
        indexLines.push(JSON.stringify({ ...record.summary, snapshot: record.inlineSnapshot }));
      }
    }

    const text = `${indexLines.join("\n")}\n`;
    await atomicWrite(historyFile, text);

    if (evicted.length > 0) {
      const retainedVersions = new Set(trimmed.map((item) => item.summary.version));
      await Promise.all(
        evicted
          .filter((item) => !retainedVersions.has(item.summary.version))
          .map((item) =>
            rm(this.memorySnapshotFile(roomId, item.summary.version), { force: true }).catch(
              () => undefined,
            ),
          ),
      );
    }
    return structuredClone(canonical);
  }

  async readMemoryRollbackIntent(roomId: string): Promise<GroupMemoryRollbackIntent | null> {
    const file = this.memoryRollbackIntentFile(roomId);
    const raw = await readText(file);
    if (raw === null) return null;
    try {
      return groupMemoryRollbackIntentSchema.parse(JSON.parse(raw));
    } catch (error) {
      this.diagnose?.(`${file}: ${String(error)}`);
      return null;
    }
  }

  async writeMemoryRollbackIntent(
    roomId: string,
    intent: GroupMemoryRollbackIntent | null,
  ): Promise<GroupMemoryRollbackIntent | null> {
    if ((await this.getCachedRoom(roomId)) === null) {
      throw new Error(`Group Room not found: ${roomId}`);
    }
    const file = this.memoryRollbackIntentFile(roomId);
    if (intent === null) {
      await rm(file, { force: true });
      return null;
    }
    const parsed = groupMemoryRollbackIntentSchema.parse(intent);
    const serialized = `${JSON.stringify(parsed, null, 2)}\n`;
    await atomicWrite(file, serialized);
    return JSON.parse(serialized) as GroupMemoryRollbackIntent;
  }

  async appendMessage(message: GroupMessage): Promise<GroupMessage> {
    const parsed = groupMessageSchema.parse(message);
    const serialized = JSON.stringify(parsed);
    const canonical = JSON.parse(serialized) as GroupMessage;
    const { roomId, seq } = canonical;
    if ((await this.getCachedRoom(roomId)) === null) {
      throw new Error(`Group Room not found: ${roomId}`);
    }
    const file = this.messageFile(roomId);
    const log = await this.loadMessageLog(roomId, file);
    const last = log.messages.at(-1);
    if (last && seq <= last.seq)
      throw new Error(`Group message seq must be greater than ${last.seq}`);

    const separator = log.hasFile && !log.endsWithNewline ? "\n" : "";
    const line = `${separator}${serialized}\n`;
    const lineBytes = BigInt(Buffer.byteLength(line, "utf8"));
    const handle = await open(file, "a", 0o600);
    let preWriteSig: FileSignature;
    let nextSig: FileSignature;
    try {
      preWriteSig = toFileSignature(await handle.stat({ bigint: true }));
      await handle.writeFile(line, "utf8");
      await handle.sync();
      nextSig = toFileSignature(await handle.stat({ bigint: true }));
    } catch (error) {
      this.evictMessageCache(roomId);
      throw error;
    } finally {
      await handle.close();
    }

    const currentCached = this.#messageCache.get(roomId);
    const baseMatches = log.hasFile
      ? log.sig !== null && preWriteSig.ino !== 0n && sameFileSignature(preWriteSig, log.sig)
      : preWriteSig.size === 0n;
    const appendMatches =
      baseMatches &&
      nextSig.ino === preWriteSig.ino &&
      nextSig.size === preWriteSig.size + lineBytes;
    if (currentCached !== undefined && sameFileSignature(currentCached.sig, nextSig)) {
      this.touchMessageCache(roomId, currentCached);
      this.enforceMessageCacheBudget(roomId);
    } else if (!appendMatches) {
      this.evictMessageCache(roomId);
    } else if (log.cacheEntry !== null && currentCached === log.cacheEntry) {
      if (currentCached.messages.length + 1 > this.#maxCachedTotalMessages) {
        this.evictMessageCache(roomId);
      } else {
        currentCached.messages.push(structuredClone(canonical));
        currentCached.sig = nextSig;
        currentCached.endsWithNewline = true;
        this.#cachedMessageCount += 1;
        this.touchMessageCache(roomId, currentCached);
        this.enforceMessageCacheBudget(roomId);
      }
    } else if (
      currentCached === undefined &&
      log.messages.length + 1 <= this.#maxCachedTotalMessages
    ) {
      const nextMessages = [...log.messages, structuredClone(canonical)];
      this.storeMessageCache(roomId, {
        sig: nextSig,
        messages: nextMessages,
        endsWithNewline: true,
      });
    } else {
      this.evictMessageCache(roomId);
    }
    return canonical;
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
      return {
        messages: messages.slice(end - clampedLimit, end).map((msg) => structuredClone(msg)),
        hasMore: true,
      };
    }
    return {
      messages: messages.slice(start, end).map((msg) => structuredClone(msg)),
      hasMore: false,
    };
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
      if (loaded.sig !== null) {
        this.storeRoomCache(roomId, loaded.sig, room);
      } else {
        this.#roomCache.delete(roomId);
      }
      return room;
    } catch (error) {
      this.#roomCache.delete(roomId);
      this.diagnose?.(`${file}: ${String(error)}`);
      return null;
    }
  }

  private storeRoomCache(roomId: string, sig: FileSignature, room: GroupRoom): void {
    this.#roomCache.delete(roomId);
    if (this.#maxCachedRooms === 0) return;
    this.#roomCache.set(roomId, { sig, room });
    while (this.#roomCache.size > this.#maxCachedRooms) {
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
    readonly sig: FileSignature | null;
    readonly cacheEntry: CachedMessageLog | null;
    readonly messages: readonly GroupMessage[];
    readonly endsWithNewline: boolean;
  }> {
    const sig = await statSignature(file);
    if (sig === null) {
      this.evictMessageCache(roomId);
      return { hasFile: false, sig: null, cacheEntry: null, messages: [], endsWithNewline: true };
    }
    const cached = this.#messageCache.get(roomId);
    if (cached !== undefined && sameFileSignature(cached.sig, sig)) {
      this.touchMessageCache(roomId, cached);
      return {
        hasFile: true,
        sig,
        cacheEntry: cached,
        messages: cached.messages,
        endsWithNewline: cached.endsWithNewline,
      };
    }
    const loaded = await readTextWithSignature(file);
    if (loaded === null) {
      this.evictMessageCache(roomId);
      return { hasFile: false, sig: null, cacheEntry: null, messages: [], endsWithNewline: true };
    }
    const messages = this.parseMessages(roomId, file, loaded.text);
    const endsWithNewline = loaded.text.length === 0 || loaded.text.endsWith("\n");
    let cacheEntry: CachedMessageLog | null = null;
    if (
      loaded.sig !== null &&
      this.#maxCachedMessageRooms > 0 &&
      messages.length <= this.#maxCachedTotalMessages
    ) {
      const entry: CachedMessageLog = {
        sig: loaded.sig,
        messages,
        endsWithNewline,
      };
      this.storeMessageCache(roomId, entry);
      if (this.#messageCache.get(roomId) === entry) {
        cacheEntry = entry;
      }
    } else {
      this.evictMessageCache(roomId);
    }
    return { hasFile: true, sig: loaded.sig, cacheEntry, messages, endsWithNewline };
  }

  private touchMessageCache(roomId: string, entry: CachedMessageLog): void {
    this.#messageCache.delete(roomId);
    this.#messageCache.set(roomId, entry);
  }

  private storeMessageCache(roomId: string, entry: CachedMessageLog): void {
    this.evictMessageCache(roomId);
    if (this.#maxCachedMessageRooms === 0 || entry.messages.length > this.#maxCachedTotalMessages) {
      return;
    }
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
        this.#messageCache.size <= this.#maxCachedMessageRooms &&
        this.#cachedMessageCount <= this.#maxCachedTotalMessages
      ) {
        return;
      }
      if (key === keepRoomId) continue;
      this.evictMessageCache(key);
    }
    if (
      this.#messageCache.size > this.#maxCachedMessageRooms ||
      this.#cachedMessageCount > this.#maxCachedTotalMessages
    ) {
      this.evictMessageCache(keepRoomId);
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

  private memoryItemsFile(roomId: string): string {
    return path.join(this.directory, `${groupRoomIdSchema.parse(roomId)}.memory-items.json`);
  }

  private memoryHistoryFile(roomId: string): string {
    return path.join(this.directory, `${groupRoomIdSchema.parse(roomId)}.memory-history.jsonl`);
  }

  private memorySnapshotsDir(roomId: string): string {
    return path.join(this.directory, `${groupRoomIdSchema.parse(roomId)}.memory-snapshots`);
  }

  private memorySnapshotFile(roomId: string, version: number): string {
    if (!Number.isSafeInteger(version) || version < 0) {
      throw new Error(`Invalid group memory snapshot version: ${version}`);
    }
    return path.join(this.memorySnapshotsDir(roomId), `v${version}.json`);
  }

  private memoryRollbackIntentFile(roomId: string): string {
    return path.join(
      this.directory,
      `${groupRoomIdSchema.parse(roomId)}.memory-rollback-intent.json`,
    );
  }
}
