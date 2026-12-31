/**
 * Bounded per-session/per-room measured row-height cache.
 *
 * Preserves measured heights across view switches at matching column widths so
 * returning to a previously read transcript restores the exact anchor row and pixel
 * offset on the first paint without estimation drift.
 */

export const MAX_KEPT_ROW_SIZE_SESSIONS = 20;
const WIDTH_TOLERANCE_PX = 2;

export interface SessionRowSizeEntry {
  readonly width: number;
  readonly sizes: ReadonlyMap<string, number>;
}

export class SessionRowSizeCache {
  private readonly entries = new Map<string, SessionRowSizeEntry>();

  constructor(private readonly maxSessions = MAX_KEPT_ROW_SIZE_SESSIONS) {}

  /** Snapshot and merge measured heights from a virtualizer cache for `sessionId`. */
  capture(
    sessionId: string,
    width: number,
    itemSizeCache: ReadonlyMap<string | number | bigint, number>,
    excludeKeys?: ReadonlySet<string | number | bigint>,
  ): void {
    if (!Number.isFinite(width) || width <= 0) return;
    const roundedWidth = Math.round(width);
    const prev = this.entries.get(sessionId);
    const sizes =
      prev !== undefined && Math.abs(prev.width - roundedWidth) <= WIDTH_TOLERANCE_PX
        ? new Map(prev.sizes)
        : new Map<string, number>();
    const prefix = `${sessionId}:`;
    for (const [key, size] of itemSizeCache) {
      if (excludeKeys?.has(key)) continue;
      if (typeof key !== "string" || !Number.isFinite(size) || size <= 0) continue;
      if (key.startsWith(prefix)) {
        sizes.set(key.slice(prefix.length), size);
      } else if (!key.includes(":")) {
        sizes.set(key, size);
      }
    }
    if (sizes.size === 0) {
      this.entries.delete(sessionId);
      return;
    }
    // Refresh LRU order.
    this.entries.delete(sessionId);
    this.entries.set(sessionId, { width: roundedWidth, sizes });
    while (this.entries.size > this.maxSessions) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  /**
   * Look up a previously measured height for `rowKey` during render (`estimateSize`),
   * ensuring the very first paint after switching back has exact `scrollHeight` and row
   * offsets without needing a second measurement render pass.
   */
  getSize(sessionId: string, rowKey: string, width: number | null): number | undefined {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) return undefined;
    if (
      width !== null &&
      Number.isFinite(width) &&
      width > 0 &&
      Math.abs(entry.width - width) > WIDTH_TOLERANCE_PX
    ) {
      return undefined;
    }
    return entry.sizes.get(rowKey);
  }

  /**
   * Seed a virtualizer's `itemSizeCache` when returning to a session at the same width.
   * Returns true if cached heights were applied, false if width changed or cache missed.
   */
  seed(
    sessionId: string,
    width: number,
    targetCache: Map<string | number | bigint, number>,
    keyPrefix = "",
  ): boolean {
    const entry = this.entries.get(sessionId);
    if (entry === undefined) return false;
    if (
      !Number.isFinite(width) ||
      width <= 0 ||
      Math.abs(entry.width - width) > WIDTH_TOLERANCE_PX
    ) {
      return false;
    }
    // Refresh LRU order on hit.
    this.entries.delete(sessionId);
    this.entries.set(sessionId, entry);
    targetCache.clear();
    for (const [key, size] of entry.sizes) {
      targetCache.set(keyPrefix ? `${keyPrefix}${key}` : key, size);
    }
    return entry.sizes.size > 0;
  }

  has(sessionId: string): boolean {
    return this.entries.has(sessionId);
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

export const sessionRowSizeCache = new SessionRowSizeCache();
