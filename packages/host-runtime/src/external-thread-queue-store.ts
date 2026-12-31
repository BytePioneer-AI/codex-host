import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { jsonObjectSchema } from "@codexhost/shared-contracts";
import type {
  ExternalQueuePausedReason,
  ExternalQueuedSubmission,
} from "./external-thread-queue.js";

export const EXTERNAL_THREAD_QUEUE_DIRNAME = "thread-queues";
export const EXTERNAL_THREAD_QUEUE_STORE_VERSION = 1;
export const EXTERNAL_THREAD_QUEUE_MAX_BYTES = 4 * 1024 * 1024;
const EXTERNAL_THREAD_QUEUE_MAX_ITEMS = 32;

const persistedQueuedSubmissionSchema = z.strictObject({
  id: z.string().min(1).max(256),
  clientUserMessageId: z.string().min(1).max(256),
  input: z.array(jsonObjectSchema),
  presentationInput: z.array(jsonObjectSchema).nullable(),
  sourceHostId: z.string().min(1).max(256).nullable(),
});

const persistedExternalThreadQueueSchema = z.strictObject({
  version: z.literal(EXTERNAL_THREAD_QUEUE_STORE_VERSION),
  threadId: z.string().min(1).max(1_024),
  items: z.array(persistedQueuedSubmissionSchema).max(EXTERNAL_THREAD_QUEUE_MAX_ITEMS),
  pausedReason: z.enum(["interrupted", "outcome-unknown", "failed"]).nullable(),
  blockedItemIds: z
    .array(z.string().min(1).max(256))
    .max(EXTERNAL_THREAD_QUEUE_MAX_ITEMS)
    .optional(),
});

export interface PersistedExternalThreadQueue {
  version: typeof EXTERNAL_THREAD_QUEUE_STORE_VERSION;
  threadId: string;
  items: ExternalQueuedSubmission[];
  pausedReason: ExternalQueuePausedReason | null;
  blockedItemIds?: string[];
}

export interface ExternalThreadQueuePersistence {
  loadAll(): Promise<readonly PersistedExternalThreadQueue[]>;
  save(threadId: string, state: PersistedExternalThreadQueue | null): void;
  flush(threadId?: string): Promise<void>;
}

export function externalThreadQueueDirectory(dataDirectory: string): string {
  return path.join(dataDirectory, EXTERNAL_THREAD_QUEUE_DIRNAME);
}

export function externalThreadQueueFilename(threadId: string): string {
  const encoded = encodeURIComponent(threadId);
  if (encoded.length <= 180) return `${encoded}.json`;
  const digest = createHash("sha256").update(threadId, "utf8").digest("hex").slice(0, 16);
  return `${encoded.slice(0, 120)}-${digest}.json`;
}

export function externalThreadQueuePath(dataDirectory: string, threadId: string): string {
  const directory = path.resolve(externalThreadQueueDirectory(dataDirectory));
  const filename = externalThreadQueueFilename(threadId);
  const resolved = path.resolve(directory, filename);
  if (path.dirname(resolved) !== directory || path.basename(resolved) !== filename) {
    throw new Error("Invalid external thread queue path");
  }
  return resolved;
}

async function assertSafeQueueDirectory(
  directory: string,
  createIfMissing: boolean,
): Promise<boolean> {
  try {
    const stats = await lstat(directory);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`Refusing to use unsafe thread queue directory: ${directory}`);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
    if (!createIfMissing) return false;
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const stats = await lstat(directory);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`Refusing to use unsafe thread queue directory: ${directory}`);
    }
    return true;
  }
}

export function serializeExternalThreadQueueRecord(record: PersistedExternalThreadQueue): {
  validated: PersistedExternalThreadQueue;
  serialized: string;
  byteLength: number;
} {
  const validated = persistedExternalThreadQueueSchema.parse(
    record,
  ) as PersistedExternalThreadQueue;
  const serialized = `${JSON.stringify(validated, null, 2)}\n`;
  const byteLength = Buffer.byteLength(serialized, "utf8");
  if (byteLength > EXTERNAL_THREAD_QUEUE_MAX_BYTES) {
    throw new Error(
      `External thread queue (${byteLength} bytes) exceeds maximum size (${EXTERNAL_THREAD_QUEUE_MAX_BYTES} bytes)`,
    );
  }
  return { validated, serialized, byteLength };
}

async function writeQueueRecordAtomic(
  dataDirectory: string,
  record: PersistedExternalThreadQueue,
): Promise<void> {
  const { validated, serialized } = serializeExternalThreadQueueRecord(record);
  const directory = externalThreadQueueDirectory(dataDirectory);
  await assertSafeQueueDirectory(directory, true);
  const target = externalThreadQueuePath(dataDirectory, validated.threadId);
  try {
    const existing = await lstat(target);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`Refusing to overwrite unsafe thread queue file: ${target}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
  }
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, serialized, { mode: 0o600, flag: "wx" });
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
}

async function deleteQueueRecord(dataDirectory: string, threadId: string): Promise<void> {
  const directory = externalThreadQueueDirectory(dataDirectory);
  const exists = await assertSafeQueueDirectory(directory, false).catch(() => false);
  if (!exists) return;
  const target = externalThreadQueuePath(dataDirectory, threadId);
  try {
    const stats = await lstat(target);
    if (stats.isSymbolicLink() || !stats.isFile()) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
    throw error;
  }
  await rm(target, { force: true });
}

async function readBoundedQueueRecord(
  filePath: string,
): Promise<PersistedExternalThreadQueue | null> {
  let stats;
  try {
    stats = await lstat(filePath);
  } catch {
    return null;
  }
  if (stats.isSymbolicLink() || !stats.isFile() || stats.size > EXTERNAL_THREAD_QUEUE_MAX_BYTES) {
    return null;
  }
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = persistedExternalThreadQueueSchema.safeParse(JSON.parse(raw));
    return parsed.success ? (parsed.data as PersistedExternalThreadQueue) : null;
  } catch {
    return null;
  }
}

interface PendingThreadWrite {
  hasPending: boolean;
  latest: PersistedExternalThreadQueue | null;
  running: Promise<void> | null;
}

/**
 * File-backed per-thread queue persistence under `<dataDir>/thread-queues/<encodedThreadId>.json`.
 * Writes for the same thread are serialized and coalesced so rapid mutations never reorder on disk.
 */
export class FileExternalThreadQueueStore implements ExternalThreadQueuePersistence {
  readonly #dataDirectory: string;
  readonly #diagnose: (error: unknown) => void;
  readonly #writes = new Map<string, PendingThreadWrite>();
  readonly #lastErrors = new Map<string, unknown>();

  constructor(dataDirectory: string, diagnose?: (error: unknown) => void) {
    this.#dataDirectory = dataDirectory;
    this.#diagnose = diagnose ?? (() => undefined);
  }

  async loadAll(): Promise<readonly PersistedExternalThreadQueue[]> {
    const directory = externalThreadQueueDirectory(this.#dataDirectory);
    let exists: boolean;
    try {
      exists = await assertSafeQueueDirectory(directory, false);
    } catch (error) {
      this.#diagnose(error);
      return [];
    }
    if (!exists) return [];
    let entries: string[];
    try {
      entries = await readdir(directory);
    } catch (error) {
      this.#diagnose(error);
      return [];
    }
    const loaded: PersistedExternalThreadQueue[] = [];
    for (const entry of entries) {
      if (!entry.endsWith(".json")) continue;
      const filePath = path.join(directory, entry);
      const record = await readBoundedQueueRecord(filePath);
      if (!record) continue;
      if (record.items.length === 0) {
        await rm(filePath, { force: true }).catch(() => undefined);
        continue;
      }
      loaded.push(record);
    }
    return loaded;
  }

  save(threadId: string, state: PersistedExternalThreadQueue | null): void {
    let entry = this.#writes.get(threadId);
    if (!entry) {
      entry = { hasPending: false, latest: null, running: null };
      this.#writes.set(threadId, entry);
    }
    entry.latest = state ? structuredClone(state) : null;
    entry.hasPending = true;
    if (entry.running) return;
    entry.running = this.#drainThread(threadId, entry);
  }

  async flush(threadId?: string): Promise<void> {
    if (threadId !== undefined) {
      // Admission for one Thread must not wait on unrelated writes or their failures.
      await this.#writes.get(threadId)?.running;
      if (this.#lastErrors.has(threadId)) throw this.#lastErrors.get(threadId);
      return;
    }
    while (this.#writes.size > 0) {
      const running = [...this.#writes.values()]
        .map((entry) => entry.running)
        .filter((promise): promise is Promise<void> => promise !== null);
      if (running.length === 0) break;
      await Promise.allSettled(running);
    }
    if (this.#lastErrors.size > 0) {
      const errors = [...this.#lastErrors.values()];
      throw errors.length === 1
        ? errors[0]
        : new AggregateError(errors, "Failed to persist one or more external thread queues");
    }
  }

  async #drainThread(threadId: string, entry: PendingThreadWrite): Promise<void> {
    try {
      while (entry.hasPending) {
        const next = entry.latest;
        entry.hasPending = false;
        entry.latest = null;
        try {
          if (next === null || next.items.length === 0) {
            await deleteQueueRecord(this.#dataDirectory, threadId);
          } else {
            await writeQueueRecordAtomic(this.#dataDirectory, next);
          }
          this.#lastErrors.delete(threadId);
        } catch (error) {
          this.#lastErrors.set(threadId, error);
          this.#diagnose(error);
        }
      }
    } finally {
      entry.running = null;
      if (!entry.hasPending && this.#writes.get(threadId) === entry) {
        this.#writes.delete(threadId);
      }
    }
  }
}
