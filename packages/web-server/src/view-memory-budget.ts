/**
 * Lightweight approximate byte estimation and idle-view pressure eviction policy
 * shared by local (`WebThreadStates`) and remote (`RemoteSessions`) view caches.
 */

/** Soft byte budget across all live history views before evicting unprotected idle views. */
export const MAX_IDLE_VIEW_BYTES = 64 * 1024 * 1024;
/** Soft count budget across all live history views before evicting unprotected idle views. */
export const MAX_LIVE_VIEWS = 24;
/** Grace window protecting a newly created view before its first follow attaches. */
export const VIEW_OPEN_GRACE_MS = 30_000;

const VIEW_BASE_OVERHEAD_BYTES = 1024;
const DEFAULT_ESTIMATE_MAX_DEPTH = 10;
const DEFAULT_ESTIMATE_MAX_NODES = 32_768;

export interface ApproxBytesOptions {
  maxDepth?: number;
  maxNodes?: number;
  maxBytes?: number;
}

export interface ViewBytesCache {
  readonly bytes: number;
  readonly turnsRef: readonly unknown[];
  readonly turnsLength: number;
  readonly eventsLength: number;
  readonly firstSeq: number;
  readonly lastSeq: number;
  readonly liveOutputSize: number;
}

export interface ViewMemoryBudgetOptions {
  /** Soft byte budget across all live views. Defaults to `MAX_IDLE_VIEW_BYTES` (64 MiB). */
  maxBytes?: number;
  /** Soft live-view count budget. Defaults to `MAX_LIVE_VIEWS` (24). */
  maxViews?: number;
  /** Grace window (ms) protecting newly installed views before first follow. Defaults to `VIEW_OPEN_GRACE_MS`. */
  openGraceMs?: number;
}

export interface ResolvedViewMemoryBudget {
  readonly maxBytes: number;
  readonly maxViews: number;
  readonly openGraceMs: number;
}

export interface PressureEvictionCandidate<TId = string> {
  readonly id: TId;
  readonly bytes: number;
  readonly lastAccessedAt: number;
  readonly protected: boolean;
}

export interface PressureEvictionResult<TId = string> {
  readonly evictedIds: readonly TId[];
  readonly evictedBytes: number;
  readonly totalBytesBefore: number;
  readonly totalBytesAfter: number;
  readonly liveViewsBefore: number;
  readonly liveViewsAfter: number;
  readonly protectedViews: number;
  readonly softOverflow: boolean;
}

export interface ViewPressureDiagnostics {
  evictionRuns: number;
  evictedViews: number;
  evictedBytes: number;
  softOverflows: number;
  lastResult?: PressureEvictionResult;
}

interface WalkState {
  bytes: number;
  nodes: number;
  readonly maxDepth: number;
  readonly maxNodes: number;
  readonly maxBytes: number;
}

function walkApproxBytes(value: unknown, depth: number, state: WalkState): void {
  if (state.nodes >= state.maxNodes || state.bytes >= state.maxBytes) return;
  state.nodes += 1;

  if (value === null || value === undefined) {
    state.bytes += 8;
    return;
  }

  switch (typeof value) {
    case "string":
      state.bytes += 32 + value.length * 2;
      return;
    case "number":
    case "boolean":
    case "bigint":
    case "symbol":
    case "function":
      state.bytes += 8;
      return;
    default:
      break;
  }

  if (ArrayBuffer.isView(value)) {
    state.bytes += 64 + value.byteLength;
    return;
  }
  if (value instanceof ArrayBuffer) {
    state.bytes += 64 + value.byteLength;
    return;
  }

  if (depth >= state.maxDepth) {
    state.bytes += 64;
    return;
  }

  if (Array.isArray(value)) {
    const len = value.length;
    state.bytes += 48 + len * 8;
    const nextDepth = depth + 1;
    for (let i = 0; i < len; i += 1) {
      if (state.nodes >= state.maxNodes || state.bytes >= state.maxBytes) {
        state.bytes += (len - i) * 32;
        return;
      }
      walkApproxBytes(value[i], nextDepth, state);
    }
    return;
  }

  if (value instanceof Map) {
    state.bytes += 64 + value.size * 24;
    const nextDepth = depth + 1;
    for (const [k, v] of value) {
      if (state.nodes >= state.maxNodes || state.bytes >= state.maxBytes) return;
      walkApproxBytes(k, nextDepth, state);
      walkApproxBytes(v, nextDepth, state);
    }
    return;
  }

  if (value instanceof Set) {
    state.bytes += 64 + value.size * 16;
    const nextDepth = depth + 1;
    for (const entry of value) {
      if (state.nodes >= state.maxNodes || state.bytes >= state.maxBytes) return;
      walkApproxBytes(entry, nextDepth, state);
    }
    return;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  state.bytes += 64 + keys.length * 16;
  const nextDepth = depth + 1;
  for (let i = 0; i < keys.length; i += 1) {
    if (state.nodes >= state.maxNodes || state.bytes >= state.maxBytes) return;
    const key = keys[i]!;
    state.bytes += key.length * 2;
    walkApproxBytes(record[key], nextDepth, state);
  }
}

/**
 * Estimate in-memory size of a structured JS value without `JSON.stringify`,
 * bounded by depth, visited node count, and optional byte cap.
 */
export function estimateApproxBytes(value: unknown, options?: ApproxBytesOptions): number {
  const maxDepth = Math.max(0, Math.floor(options?.maxDepth ?? DEFAULT_ESTIMATE_MAX_DEPTH));
  const maxNodes = Math.max(1, Math.floor(options?.maxNodes ?? DEFAULT_ESTIMATE_MAX_NODES));
  const maxBytes = options?.maxBytes !== undefined ? Math.max(0, options.maxBytes) : Infinity;
  const state: WalkState = { bytes: 0, nodes: 0, maxDepth, maxNodes, maxBytes };
  walkApproxBytes(value, 0, state);
  return Math.min(state.bytes, maxBytes);
}

/** Estimate memory footprint of one history view, reusing `cache` when structure is unchanged. */
export function estimateViewBytes(
  turns: readonly unknown[],
  events: readonly unknown[],
  firstSeq: number,
  lastSeq: number,
  liveOutput: ReadonlyMap<string, string>,
  cache: ViewBytesCache | undefined,
): ViewBytesCache {
  if (
    cache !== undefined &&
    cache.turnsRef === turns &&
    cache.turnsLength === turns.length &&
    cache.eventsLength === events.length &&
    cache.firstSeq === firstSeq &&
    cache.lastSeq === lastSeq &&
    cache.liveOutputSize === liveOutput.size
  ) {
    return cache;
  }
  let liveOutputBytes = 64;
  for (const [key, value] of liveOutput) {
    liveOutputBytes += 64 + (key.length + value.length) * 2;
  }
  const bytes =
    VIEW_BASE_OVERHEAD_BYTES +
    estimateApproxBytes(turns) +
    estimateApproxBytes(events) +
    liveOutputBytes;
  return {
    bytes,
    turnsRef: turns,
    turnsLength: turns.length,
    eventsLength: events.length,
    firstSeq,
    lastSeq,
    liveOutputSize: liveOutput.size,
  };
}

export function resolveViewMemoryBudget(
  options?: ViewMemoryBudgetOptions,
): ResolvedViewMemoryBudget {
  return {
    maxBytes: Math.max(0, Math.floor(options?.maxBytes ?? MAX_IDLE_VIEW_BYTES)),
    maxViews: Math.max(0, Math.floor(options?.maxViews ?? MAX_LIVE_VIEWS)),
    openGraceMs: Math.max(0, Math.floor(options?.openGraceMs ?? VIEW_OPEN_GRACE_MS)),
  };
}

export function createViewPressureDiagnostics(): ViewPressureDiagnostics {
  return {
    evictionRuns: 0,
    evictedViews: 0,
    evictedBytes: 0,
    softOverflows: 0,
  };
}

/**
 * Select unprotected idle views to evict (oldest `lastAccessedAt` first) until both
 * byte and view-count budgets are satisfied or no unprotected candidates remain.
 */
export function selectPressureEvictions<TId = string>(
  candidates: readonly PressureEvictionCandidate<TId>[],
  budget: ResolvedViewMemoryBudget,
): PressureEvictionResult<TId> {
  let totalBytesBefore = 0;
  let protectedViews = 0;
  const evictable: PressureEvictionCandidate<TId>[] = [];
  for (const candidate of candidates) {
    totalBytesBefore += candidate.bytes;
    if (candidate.protected) protectedViews += 1;
    else evictable.push(candidate);
  }
  const liveViewsBefore = candidates.length;
  if (totalBytesBefore <= budget.maxBytes && liveViewsBefore <= budget.maxViews) {
    return {
      evictedIds: [],
      evictedBytes: 0,
      totalBytesBefore,
      totalBytesAfter: totalBytesBefore,
      liveViewsBefore,
      liveViewsAfter: liveViewsBefore,
      protectedViews,
      softOverflow: false,
    };
  }

  evictable.sort((left, right) => left.lastAccessedAt - right.lastAccessedAt);

  const evictedIds: TId[] = [];
  let evictedBytes = 0;
  let totalBytesAfter = totalBytesBefore;
  let liveViewsAfter = liveViewsBefore;
  for (const candidate of evictable) {
    if (totalBytesAfter <= budget.maxBytes && liveViewsAfter <= budget.maxViews) break;
    evictedIds.push(candidate.id);
    evictedBytes += candidate.bytes;
    totalBytesAfter -= candidate.bytes;
    liveViewsAfter -= 1;
  }

  const softOverflow = totalBytesAfter > budget.maxBytes || liveViewsAfter > budget.maxViews;
  return {
    evictedIds,
    evictedBytes,
    totalBytesBefore,
    totalBytesAfter,
    liveViewsBefore,
    liveViewsAfter,
    protectedViews,
    softOverflow,
  };
}

export function recordPressureEviction(
  diagnostics: ViewPressureDiagnostics,
  result: PressureEvictionResult,
): void {
  if (result.evictedIds.length > 0 || result.softOverflow) {
    diagnostics.evictionRuns += 1;
    diagnostics.evictedViews += result.evictedIds.length;
    diagnostics.evictedBytes += result.evictedBytes;
    if (result.softOverflow) diagnostics.softOverflows += 1;
    diagnostics.lastResult = result;
  }
}

export function evictViewsUnderBudget<TEntry>(
  entries: Iterable<[string, TEntry]>,
  inspect: (id: string, entry: TEntry) => PressureEvictionCandidate | undefined,
  evict: (id: string) => void,
  budget: ResolvedViewMemoryBudget,
  diagnostics: ViewPressureDiagnostics,
): PressureEvictionResult {
  const candidates: PressureEvictionCandidate[] = [];
  for (const [id, entry] of entries) {
    const candidate = inspect(id, entry);
    if (candidate) candidates.push(candidate);
  }
  const result = selectPressureEvictions(candidates, budget);
  for (const id of result.evictedIds) evict(id);
  recordPressureEviction(diagnostics, result);
  return result;
}
