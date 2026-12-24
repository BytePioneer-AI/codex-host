import type { HostThreadId } from "@codexhost/shared-contracts";
import type { StoredTurnMappingV1 } from "./records.js";

export const MAX_CACHED_TURN_MAPPING_THREADS = 128;
export const MAX_TURN_MAPPINGS_CACHE_BYTES = 16 * 1024 * 1024;
export const MAX_TURN_MAPPINGS_CACHE_ENTRY_BYTES = 8 * 1024 * 1024;

const MAX_ESTIMATE_DEPTH = 32;
const MAX_ESTIMATE_NODES = 100_000;

export interface TurnMappingsCacheOptions {
  readonly maxEntries?: number;
  readonly maxBytes?: number;
  readonly maxEntryBytes?: number;
}

export interface TurnMappingsCacheStats {
  readonly size: number;
  readonly totalBytes: number;
}

interface StoredTurnMappingsEntry {
  readonly turnMappings: StoredTurnMappingV1[];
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

function accumulateJsonValueBytes(value: unknown, depth: number, state: EstimateState): void {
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
  if (kind === "number" || kind === "boolean") {
    state.bytes += 8;
    return;
  }
  if (kind !== "object") {
    state.bytes += 8;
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
      accumulateJsonValueBytes(value[index], depth + 1, state);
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
    accumulateJsonValueBytes(record[key], depth + 1, state);
  }
}

/**
 * Estimates in-memory byte usage for one Thread's Turn mappings without `JSON.stringify`.
 * Short-circuits once `stopAtBytes` is exceeded.
 */
export function estimateTurnMappingsBytes(
  hostThreadId: string,
  turnMappings: readonly StoredTurnMappingV1[],
  stopAtBytes = Number.POSITIVE_INFINITY,
): number {
  const state: EstimateState = {
    bytes: 96 + hostThreadId.length * 2,
    nodes: 0,
    limit: stopAtBytes,
  };
  for (let index = 0; index < turnMappings.length; index += 1) {
    const mapping = turnMappings[index];
    if (!mapping) continue;
    const ref = mapping.nativeTurnRef;
    state.bytes +=
      96 +
      mapping.hostTurnId.length * 2 +
      ref.harnessId.length * 2 +
      ref.nativeSessionId.length * 2 +
      ref.nativeTurnKey.length * 2;
    if (mapping.liveOutcome !== undefined) {
      state.bytes += 24 + mapping.liveOutcome.length * 2;
    }
    const checkpoint = mapping.nativeCheckpointRef;
    if (checkpoint !== undefined) {
      state.bytes +=
        80 +
        checkpoint.harnessId.length * 2 +
        checkpoint.nativeSessionId.length * 2 +
        checkpoint.checkpointId.length * 2;
      if (checkpoint.locator !== undefined) {
        accumulateJsonValueBytes(checkpoint.locator, 0, state);
      }
    }
    if (state.bytes > state.limit) break;
  }
  return state.bytes;
}

/**
 * Byte- and count-bounded LRU cache for persisted Thread Turn mappings.
 * Byte size is estimated once per write; LRU hits promote entries in O(1) without re-estimating.
 */
export class TurnMappingsCache {
  readonly #entries = new Map<HostThreadId, StoredTurnMappingsEntry>();
  readonly #maxEntries: number;
  readonly #maxBytes: number;
  readonly #maxEntryBytes: number;
  #totalBytes = 0;

  constructor(options?: TurnMappingsCacheOptions) {
    this.#maxEntries = normalizeCap(options?.maxEntries, MAX_CACHED_TURN_MAPPING_THREADS);
    this.#maxBytes = normalizeCap(options?.maxBytes, MAX_TURN_MAPPINGS_CACHE_BYTES);
    this.#maxEntryBytes = Math.min(
      normalizeCap(options?.maxEntryBytes, MAX_TURN_MAPPINGS_CACHE_ENTRY_BYTES),
      this.#maxBytes,
    );
  }

  get size(): number {
    return this.#entries.size;
  }

  get totalBytes(): number {
    return this.#totalBytes;
  }

  stats(): TurnMappingsCacheStats {
    return { size: this.#entries.size, totalBytes: this.#totalBytes };
  }

  get(hostThreadId: HostThreadId, touch = false): StoredTurnMappingV1[] | undefined {
    const entry = this.#entries.get(hostThreadId);
    if (!entry) return undefined;
    if (touch) {
      this.#entries.delete(hostThreadId);
      this.#entries.set(hostThreadId, entry);
    }
    return entry.turnMappings;
  }

  set(hostThreadId: HostThreadId, turnMappings: StoredTurnMappingV1[]): boolean {
    // Remove any prior entry first so overwrites refresh LRU order and oversized updates drop stale data.
    this.delete(hostThreadId);
    if (this.#maxEntries <= 0 || this.#maxBytes <= 0 || this.#maxEntryBytes <= 0) {
      return false;
    }
    const estimatedBytes = estimateTurnMappingsBytes(
      hostThreadId,
      turnMappings,
      this.#maxEntryBytes,
    );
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
    this.#entries.set(hostThreadId, { turnMappings, estimatedBytes });
    this.#totalBytes += estimatedBytes;
    return true;
  }

  delete(hostThreadId: HostThreadId): boolean {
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
