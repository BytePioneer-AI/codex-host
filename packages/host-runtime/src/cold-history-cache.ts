import type { JsonObject, TodoPlan } from "@codexhost/protocol-core";

export const DEFAULT_MAX_COLD_HISTORY_ENTRIES = 32;
export const MAX_COLD_HISTORY_BYTES = 32 * 1024 * 1024;
export const MAX_COLD_HISTORY_ENTRY_BYTES = 16 * 1024 * 1024;

const MAX_ESTIMATE_DEPTH = 32;
const MAX_ESTIMATE_NODES = 100_000;

export interface ColdHistoryEntry {
  readonly revision: number;
  readonly turns: JsonObject[];
  readonly historicalPlans: Map<string, TodoPlan>;
}

export interface ColdHistoryCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxEntryBytes?: number;
}

export interface ColdHistoryCacheStats {
  readonly size: number;
  readonly totalBytes: number;
}

interface StoredColdHistoryEntry extends ColdHistoryEntry {
  readonly estimatedBytes: number;
}

interface EstimateState {
  bytes: number;
  nodes: number;
  readonly limit: number;
}

function normalizeCap(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return value > 0 ? Number.MAX_SAFE_INTEGER : 0;
  return Math.max(0, Math.floor(value));
}

function accumulateValueBytes(value: unknown, depth: number, state: EstimateState): void {
  if (state.bytes > state.limit) return;
  if (value === null || value === undefined) {
    state.bytes += 8;
    return;
  }
  const kind = typeof value;
  if (kind === "string") {
    state.bytes += 24 + (value as string).length * 2;
    return;
  }
  if (kind === "number" || kind === "boolean" || kind === "symbol") {
    state.bytes += 8;
    return;
  }
  if (kind === "bigint") {
    state.bytes += 16;
    return;
  }
  if (kind !== "object") {
    state.bytes += 8;
    return;
  }

  if (value instanceof ArrayBuffer) {
    state.bytes += 32 + value.byteLength;
    return;
  }
  if (ArrayBuffer.isView(value)) {
    state.bytes += 32 + value.byteLength;
    return;
  }
  if (value instanceof Date) {
    state.bytes += 32;
    return;
  }

  state.nodes += 1;
  if (depth >= MAX_ESTIMATE_DEPTH) {
    state.bytes += 64;
    return;
  }
  if (state.nodes > MAX_ESTIMATE_NODES) {
    state.bytes += Array.isArray(value) ? 32 + value.length * 16 : 64;
    return;
  }

  if (Array.isArray(value)) {
    state.bytes += 32;
    for (let index = 0; index < value.length; index += 1) {
      if (state.bytes > state.limit) return;
      if (state.nodes >= MAX_ESTIMATE_NODES) {
        state.bytes += (value.length - index) * 8;
        return;
      }
      accumulateValueBytes(value[index], depth + 1, state);
    }
    return;
  }

  if (value instanceof Map) {
    state.bytes += 48;
    for (const [key, entryValue] of value) {
      if (state.bytes > state.limit) return;
      if (state.nodes >= MAX_ESTIMATE_NODES) {
        state.bytes += 64;
        return;
      }
      state.bytes += 24;
      accumulateValueBytes(key, depth + 1, state);
      accumulateValueBytes(entryValue, depth + 1, state);
    }
    return;
  }

  if (value instanceof Set) {
    state.bytes += 48;
    for (const entryValue of value) {
      if (state.bytes > state.limit) return;
      if (state.nodes >= MAX_ESTIMATE_NODES) {
        state.bytes += 64;
        return;
      }
      state.bytes += 16;
      accumulateValueBytes(entryValue, depth + 1, state);
    }
    return;
  }

  const record = value as Record<string, unknown>;
  state.bytes += 48;
  for (const key in record) {
    if (!Object.hasOwn(record, key)) continue;
    if (state.bytes > state.limit) return;
    if (state.nodes >= MAX_ESTIMATE_NODES) {
      state.bytes += 64;
      return;
    }
    state.bytes += 16 + key.length * 2;
    accumulateValueBytes(record[key], depth + 1, state);
  }
}

/**
 * Estimates in-memory byte usage for a cached cold history entry without `JSON.stringify`.
 * Includes both `turns` and `historicalPlans` and short-circuits once `stopAtBytes` is exceeded.
 */
export function estimateColdHistoryEntryBytes(
  hostThreadId: string,
  entry: ColdHistoryEntry,
  stopAtBytes = Number.POSITIVE_INFINITY,
): number {
  const state: EstimateState = {
    bytes: 80 + hostThreadId.length * 2,
    nodes: 0,
    limit: stopAtBytes,
  };
  accumulateValueBytes(entry.turns, 0, state);
  if (state.bytes <= state.limit) {
    state.bytes += 48;
    for (const [turnId, plan] of entry.historicalPlans) {
      if (state.bytes > state.limit) break;
      state.bytes += 48 + turnId.length * 2;
      state.bytes += plan.explanation !== null ? 24 + plan.explanation.length * 2 : 8;
      state.bytes += 32;
      for (let index = 0; index < plan.plan.length; index += 1) {
        const item = plan.plan[index];
        if (!item) continue;
        state.bytes += 64 + item.step.length * 2 + item.status.length * 2;
        if (state.bytes > state.limit) break;
      }
    }
  }
  return state.bytes;
}

/**
 * Byte- and count-bounded FIFO cache for cold Thread histories consumed on resume.
 * Each entry's byte size is estimated once on write and cached to keep accounting O(1).
 */
export class ColdHistoryCache {
  readonly #entries = new Map<string, StoredColdHistoryEntry>();
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #maxEntryBytes: number;
  #totalBytes = 0;

  constructor(options?: ColdHistoryCacheOptions) {
    this.#maxEntries = normalizeCap(options?.maxEntries, DEFAULT_MAX_COLD_HISTORY_ENTRIES);
    this.#maxBytes = normalizeCap(options?.maxBytes, MAX_COLD_HISTORY_BYTES);
    this.#maxEntryBytes = Math.min(
      normalizeCap(options?.maxEntryBytes, MAX_COLD_HISTORY_ENTRY_BYTES),
      this.#maxBytes,
    );
  }

  get size(): number {
    return this.#entries.size;
  }

  get totalBytes(): number {
    return this.#totalBytes;
  }

  stats(): ColdHistoryCacheStats {
    return { size: this.#entries.size, totalBytes: this.#totalBytes };
  }

  set(hostThreadId: string, entry: ColdHistoryEntry): boolean {
    // Remove any existing entry first so replacements refresh order and oversized writes drop stale data.
    this.delete(hostThreadId);
    if (this.#maxEntries <= 0 || this.#maxBytes <= 0 || this.#maxEntryBytes <= 0) {
      return false;
    }
    const estimatedBytes = estimateColdHistoryEntryBytes(hostThreadId, entry, this.#maxEntryBytes);
    if (estimatedBytes > this.#maxEntryBytes) {
      return false;
    }
    while (
      this.#entries.size > 0 &&
      (this.#entries.size >= this.#maxEntries || this.#totalBytes + estimatedBytes > this.#maxBytes)
    ) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.delete(oldest);
    }
    this.#entries.set(hostThreadId, {
      revision: entry.revision,
      turns: entry.turns,
      historicalPlans: entry.historicalPlans,
      estimatedBytes,
    });
    this.#totalBytes += estimatedBytes;
    return true;
  }

  take(hostThreadId: string): ColdHistoryEntry | undefined {
    const existing = this.#entries.get(hostThreadId);
    if (!existing) return undefined;
    this.#entries.delete(hostThreadId);
    this.#totalBytes = Math.max(0, this.#totalBytes - existing.estimatedBytes);
    return existing;
  }

  delete(hostThreadId: string): boolean {
    const existing = this.#entries.get(hostThreadId);
    if (!existing) return false;
    this.#entries.delete(hostThreadId);
    this.#totalBytes = Math.max(0, this.#totalBytes - existing.estimatedBytes);
    return true;
  }

  clear(): void {
    this.#entries.clear();
    this.#totalBytes = 0;
  }
}
