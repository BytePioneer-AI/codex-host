import { randomBytes } from "node:crypto";
import type { StoredSectionPlacementV1, StoredThreadSummaryV1 } from "@codexhost/mapping-store";
import {
  decodeOfficialThreadListPage,
  encodeHostThreadListCursor,
  type DecodedThreadListRequest,
  type HostThreadListBackwardsPrefix,
  type HostThreadListCursor,
  type JsonObject,
  type OfficialThreadListPage,
  type ThreadListExternalAnchor,
  type ThreadListSortDirection,
  type ThreadListSortKey,
} from "@codexhost/protocol-core";

import {
  compareThreadListEntries,
  externalAnchor,
  listExternalThreadMetadata,
  officialThreadListEntry,
  type ExternalThreadListRuntimeState,
  type ThreadListEntry,
} from "./external-thread-list.js";

import type { OfficialThreadListCallKind, ThreadListTiming } from "./thread-list-timing.js";
import {
  isShadowedOfficialThread,
  type OfficialImportTimes,
} from "./official-import-duplicates.js";

export const MAX_OFFICIAL_PAGE_REQUESTS = 256;
const MAX_OFFICIAL_FETCH_LIMIT = 100;
const OFFICIAL_TIE_ANCHOR = "\uffff";
const STATE_DB_REJECTION_PATTERN = /useStateDbOnly|use_state_db_only|state[_ ]?db/iu;

export type StateDbFallbackReason = "unsupported" | "empty_with_legacy_rollouts";

export class OfficialThreadListError extends Error {
  constructor(readonly rpcError: JsonObject) {
    super(typeof rpcError.message === "string" ? rpcError.message : "Official thread/list failed");
    this.name = "OfficialThreadListError";
  }
}

export interface AggregatedThreadListPage extends JsonObject {
  data: JsonObject[];
  nextCursor: string | null;
  backwardsCursor: string | null;
}

export interface OfficialThreadListBatchCacheEntry {
  readonly queryFingerprint: string;
  readonly sortDirection: ThreadListSortDirection;
  readonly batchStart: string | null;
  readonly useStateDbOnly: boolean | undefined;
  readonly entries: readonly ThreadListEntry[];
  readonly nextCursor: string | null;
  readonly backwardsCursor: string | null;
  readonly createdAtMs: number;
}

/**
 * Bounded short-TTL cache of partially consumed official `thread/list` pages.
 * Eliminates serial `cursor_repair` prefix re-queries and avoids re-fetching
 * unconsumed official suffixes on warm pagination continuations.
 */
export class OfficialThreadListRemainderCache {
  static readonly DEFAULT_TTL_MS = 30_000;
  static readonly DEFAULT_MAX_ENTRIES = 64;

  readonly #ttlMs: number;
  readonly #maxEntries: number;
  readonly #now: () => number;
  readonly #entries = new Map<string, OfficialThreadListBatchCacheEntry>();
  #sequence = 0;

  constructor(options: { ttlMs?: number; maxEntries?: number; now?: () => number } = {}) {
    this.#ttlMs = options.ttlMs ?? OfficialThreadListRemainderCache.DEFAULT_TTL_MS;
    this.#maxEntries = options.maxEntries ?? OfficialThreadListRemainderCache.DEFAULT_MAX_ENTRIES;
    this.#now = options.now ?? Date.now;
  }

  get size(): number {
    return this.#entries.size;
  }

  put(input: Omit<OfficialThreadListBatchCacheEntry, "createdAtMs">): string {
    const token = `b${(++this.#sequence).toString(36)}_${randomBytes(6).toString("base64url")}`;
    const entry: OfficialThreadListBatchCacheEntry = {
      ...input,
      createdAtMs: this.#now(),
    };
    this.#evictExpired();
    while (this.#entries.size >= this.#maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
    this.#entries.set(token, entry);
    return token;
  }

  get(
    token: string,
    expected: {
      queryFingerprint: string;
      sortDirection: ThreadListSortDirection;
      batchStart: string | null;
      useStateDbOnly?: boolean | undefined;
    },
  ): OfficialThreadListBatchCacheEntry | null {
    const entry = this.#entries.get(token);
    if (!entry) return null;
    if (this.#now() - entry.createdAtMs > this.#ttlMs) {
      this.#entries.delete(token);
      return null;
    }
    if (
      entry.queryFingerprint !== expected.queryFingerprint ||
      entry.sortDirection !== expected.sortDirection ||
      entry.batchStart !== expected.batchStart ||
      entry.useStateDbOnly !== expected.useStateDbOnly
    ) {
      return null;
    }
    // Refresh recency for LRU ordering while preserving original creation timestamp for TTL.
    this.#entries.delete(token);
    this.#entries.set(token, entry);
    return entry;
  }

  invalidate(): void {
    this.#entries.clear();
  }

  #evictExpired(): void {
    const now = this.#now();
    for (const [key, entry] of this.#entries) {
      if (now - entry.createdAtMs > this.#ttlMs) this.#entries.delete(key);
    }
  }
}

/**
 * Default non-archived descending `thread/list` queries without a search term or
 * explicit `useStateDbOnly` override can use the Codex state DB fast path safely.
 * Ascending and archived queries keep the full official scan for historical parity.
 */
export function isAutoStateDbOnlyEligible(query: DecodedThreadListRequest): boolean {
  return (
    query.params.useStateDbOnly === undefined &&
    query.archived === false &&
    query.sortDirection === "desc" &&
    query.searchTerm === null &&
    query.sortKey !== "section_position"
  );
}

export function isStateDbOnlyRejectionError(error: unknown): boolean {
  if (!(error instanceof OfficialThreadListError)) return false;
  if (error.rpcError.code === -32602) return true;
  const message = typeof error.rpcError.message === "string" ? error.rpcError.message : "";
  return STATE_DB_REJECTION_PATTERN.test(message);
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function officialThreadListPageFromResponse(response: JsonObject): OfficialThreadListPage {
  if (isRecord(response.error)) {
    if (!Number.isSafeInteger(response.error.code) || typeof response.error.message !== "string") {
      throw new Error("Official thread/list error response is invalid");
    }
    throw new OfficialThreadListError(response.error);
  }
  if (!("result" in response)) throw new Error("Official thread/list response has no result");
  return decodeOfficialThreadListPage(response.result);
}

function opposite(direction: ThreadListSortDirection): ThreadListSortDirection {
  return direction === "asc" ? "desc" : "asc";
}

function officialParams(
  query: DecodedThreadListRequest,
  cursor: string | null,
  limit: number,
  options: {
    direction?: ThreadListSortDirection;
    useStateDbOnly?: boolean | undefined;
  } = {},
): JsonObject {
  const params: JsonObject = {
    ...query.params,
    ...(options.direction ? { sortDirection: options.direction } : {}),
    cursor,
    limit,
  };
  if (options.useStateDbOnly === true) {
    params.useStateDbOnly = true;
  } else if (options.useStateDbOnly === false) {
    delete params.useStateDbOnly;
  }
  return params;
}

function cursorValue(input: {
  query: DecodedThreadListRequest;
  direction: ThreadListSortDirection;
  officialCursor: string | null;
  officialDone: boolean;
  officialSkip?: number | undefined;
  officialBatchToken?: string | undefined;
  officialBackwardsPrefix?: HostThreadListBackwardsPrefix | undefined;
  officialStateDbOnly?: boolean | undefined;
  externalAnchor: ThreadListExternalAnchor | null;
  externalDone: boolean;
}): string {
  return encodeHostThreadListCursor({
    queryFingerprint: input.query.queryFingerprint,
    sortDirection: input.direction,
    officialCursor: input.officialCursor,
    officialDone: input.officialDone,
    ...(input.officialSkip !== undefined && input.officialSkip > 0
      ? { officialSkip: input.officialSkip }
      : {}),
    ...(input.officialBatchToken !== undefined
      ? { officialBatchToken: input.officialBatchToken }
      : {}),
    ...(input.officialBackwardsPrefix !== undefined
      ? { officialBackwardsPrefix: input.officialBackwardsPrefix }
      : {}),
    ...(input.officialStateDbOnly !== undefined
      ? { officialStateDbOnly: input.officialStateDbOnly }
      : {}),
    externalAnchor: input.externalAnchor,
    externalDone: input.externalDone,
  });
}

export async function aggregateThreadList(input: {
  query: DecodedThreadListRequest;
  records: readonly StoredThreadSummaryV1[];
  sharedThreads?: readonly JsonObject[];
  /** Official Threads Codex imported from Sessions codexhost lists itself; untouched ones are skipped. */
  officialImportTimes?: OfficialImportTimes;
  runtimeFor(threadId: string): ExternalThreadListRuntimeState | null;
  placementOf?(threadId: string): StoredSectionPlacementV1 | undefined;
  isHiddenFromSidebar?(threadId: string): boolean;
  requestOfficialPage(params: JsonObject): Promise<OfficialThreadListPage>;
  timing?: ThreadListTiming;
  officialRemainderCache?: OfficialThreadListRemainderCache;
  /** Enable automatic `useStateDbOnly: true` fast path on eligible descending queries. */
  autoStateDbOnly?: boolean;
  /** Optional check used only when an auto `useStateDbOnly` first page returns empty. */
  hasLegacyOfficialRollouts?: () => Promise<boolean>;
  /** Called if an automatic `useStateDbOnly` attempt falls back to standard official scan. */
  onStateDbFallback?: (reason: StateDbFallbackReason) => void;
}): Promise<AggregatedThreadListPage> {
  const { query } = input;
  if (!query.supportsExternal || query.sortKey === "section_position") {
    throw new Error("External aggregation is not supported for query");
  }
  const externalSortKey: ThreadListSortKey = query.sortKey;
  const start: HostThreadListCursor = query.cursor ?? {
    queryFingerprint: query.queryFingerprint,
    sortDirection: query.sortDirection,
    officialCursor: null,
    officialDone: false,
    externalAnchor: null,
    externalDone: false,
  };
  const readExternal = () =>
    start.externalDone
      ? { data: [], hasMore: false }
      : listExternalThreadMetadata({
          records: input.records,
          ...(input.sharedThreads ? { sharedThreads: input.sharedThreads } : {}),
          query,
          runtimeFor: input.runtimeFor,
          ...(input.placementOf ? { placementOf: input.placementOf } : {}),
          ...(input.isHiddenFromSidebar ? { isHiddenFromSidebar: input.isHiddenFromSidebar } : {}),
          anchor: start.externalAnchor,
          limit: query.limit,
        });
  const externalPage = input.timing ? input.timing.external(readExternal) : readExternal();
  let externalIndex = 0;

  let effectiveStateDbOnly: boolean | undefined;
  let autoStateDbFallbackAllowed = false;
  if (query.cursor === null) {
    if (input.autoStateDbOnly === true && isAutoStateDbOnlyEligible(query)) {
      effectiveStateDbOnly = true;
      autoStateDbFallbackAllowed = true;
    }
  } else if (start.officialStateDbOnly !== undefined) {
    effectiveStateDbOnly = start.officialStateDbOnly;
    autoStateDbFallbackAllowed =
      start.officialStateDbOnly === true &&
      start.officialCursor === null &&
      query.params.useStateDbOnly === undefined;
  }

  let officialCursor = start.officialCursor;
  let officialDone = start.officialDone;
  let pendingOfficialSkip = start.officialSkip ?? 0;
  let officialBatchStart = officialCursor;
  let officialBatch: OfficialThreadListPage | null = null;
  let officialEntries: ThreadListEntry[] = [];
  let officialIndex = 0;
  let officialBatchToken: string | undefined;
  let firstOfficialBackwardsCursor: string | null | undefined;
  let firstOfficialBackwardsPrefix: HostThreadListBackwardsPrefix | undefined;
  let firstOfficialBatchTokenForBackwards: string | undefined;
  let officialRequestCount = 0;

  const backwardsPrefixCursor = start.officialBackwardsPrefix?.cursor ?? null;
  const backwardsPrefixCount = start.officialBackwardsPrefix?.count ?? 0;
  let backwardsPrefixStateDbOnly = start.officialBackwardsPrefix?.useStateDbOnly;
  let backwardsPrefixEntries: ThreadListEntry[] | null = null;
  let backwardsPrefixIndex = 0;
  let backwardsPrefixLoaded = backwardsPrefixCount === 0;
  let backwardsPrefixCacheToken: string | undefined;

  if (backwardsPrefixCount > 0 && start.officialBatchToken && input.officialRemainderCache) {
    const cached = input.officialRemainderCache.get(start.officialBatchToken, {
      queryFingerprint: query.queryFingerprint,
      sortDirection: opposite(query.sortDirection),
      batchStart: backwardsPrefixCursor,
      useStateDbOnly: backwardsPrefixStateDbOnly,
    });
    if (cached && cached.entries.length >= backwardsPrefixCount) {
      backwardsPrefixEntries = cached.entries.slice(0, backwardsPrefixCount).reverse();
      backwardsPrefixLoaded = true;
      backwardsPrefixCacheToken = start.officialBatchToken;
      input.timing?.recordOfficialCacheHit();
    }
  } else if (
    backwardsPrefixCount === 0 &&
    !officialDone &&
    start.officialBatchToken &&
    input.officialRemainderCache
  ) {
    const cached = input.officialRemainderCache.get(start.officialBatchToken, {
      queryFingerprint: query.queryFingerprint,
      sortDirection: query.sortDirection,
      batchStart: officialCursor,
      useStateDbOnly: effectiveStateDbOnly,
    });
    if (cached && pendingOfficialSkip < cached.entries.length) {
      officialBatchStart = cached.batchStart;
      officialBatch = {
        data: [],
        nextCursor: cached.nextCursor,
        backwardsCursor: cached.backwardsCursor,
      };
      officialEntries = [...cached.entries];
      officialIndex = pendingOfficialSkip;
      officialBatchToken = start.officialBatchToken;
      firstOfficialBackwardsCursor = cached.backwardsCursor;
      if (pendingOfficialSkip > 0) {
        firstOfficialBackwardsPrefix = {
          cursor: cached.batchStart,
          count: pendingOfficialSkip,
          ...(effectiveStateDbOnly !== undefined ? { useStateDbOnly: effectiveStateDbOnly } : {}),
        };
        firstOfficialBatchTokenForBackwards = start.officialBatchToken;
      }
      pendingOfficialSkip = 0;
      input.timing?.recordOfficialCacheHit();
    }
  }

  const externalIds = new Set<string>(input.records.map((record) => record.hostThreadId));
  for (const thread of input.sharedThreads ?? []) externalIds.add(String(thread.id));

  const issueOfficialRpc = async (
    cursor: string | null,
    limit: number,
    kind: OfficialThreadListCallKind,
    options: {
      direction?: ThreadListSortDirection;
      useStateDbOnly?: boolean | undefined;
    } = {},
  ): Promise<OfficialThreadListPage> => {
    officialRequestCount += 1;
    const params = officialParams(query, cursor, limit, options);
    const request = () => input.requestOfficialPage(params);
    return input.timing ? input.timing.official(kind, params, request) : request();
  };

  const requestOfficial = async (
    cursor: string | null,
    limit: number,
    kind: OfficialThreadListCallKind = "page",
    direction?: ThreadListSortDirection,
  ): Promise<OfficialThreadListPage> => {
    const allowFallback =
      kind === "page" &&
      direction === undefined &&
      autoStateDbFallbackAllowed &&
      effectiveStateDbOnly === true &&
      cursor === null &&
      officialRequestCount === 0;
    const requestStateDbOnly =
      kind === "backwards_prefix" ? backwardsPrefixStateDbOnly : effectiveStateDbOnly;

    let page: OfficialThreadListPage;
    try {
      page = await issueOfficialRpc(cursor, limit, kind, {
        ...(direction ? { direction } : {}),
        useStateDbOnly: requestStateDbOnly,
      });
    } catch (error) {
      if (allowFallback && isStateDbOnlyRejectionError(error)) {
        effectiveStateDbOnly = false;
        autoStateDbFallbackAllowed = false;
        input.timing?.recordStateDbFallback();
        input.onStateDbFallback?.("unsupported");
        return issueOfficialRpc(cursor, limit, kind, { useStateDbOnly: false });
      }
      if (
        kind === "backwards_prefix" &&
        requestStateDbOnly === true &&
        isStateDbOnlyRejectionError(error)
      ) {
        backwardsPrefixStateDbOnly = false;
        input.timing?.recordStateDbFallback();
        input.onStateDbFallback?.("unsupported");
        return issueOfficialRpc(cursor, limit, kind, {
          ...(direction ? { direction } : {}),
          useStateDbOnly: false,
        });
      }
      throw error;
    }

    if (
      allowFallback &&
      page.data.length === 0 &&
      page.nextCursor === null &&
      input.hasLegacyOfficialRollouts &&
      (await input.hasLegacyOfficialRollouts())
    ) {
      effectiveStateDbOnly = false;
      autoStateDbFallbackAllowed = false;
      input.timing?.recordStateDbFallback();
      input.onStateDbFallback?.("empty_with_legacy_rollouts");
      return issueOfficialRpc(cursor, limit, kind, { useStateDbOnly: false });
    }
    return page;
  };

  const ensureOfficial = async (): Promise<ThreadListEntry | null> => {
    if (!backwardsPrefixLoaded) {
      if (officialRequestCount >= MAX_OFFICIAL_PAGE_REQUESTS) return null;
      const prefixPage = await requestOfficial(
        backwardsPrefixCursor,
        backwardsPrefixCount,
        "backwards_prefix",
        opposite(query.sortDirection),
      );
      backwardsPrefixEntries = prefixPage.data
        .slice(0, backwardsPrefixCount)
        .map((thread) => officialThreadListEntry(thread, externalSortKey))
        .reverse();
      backwardsPrefixLoaded = true;
    }
    if (backwardsPrefixEntries && backwardsPrefixIndex < backwardsPrefixEntries.length) {
      return backwardsPrefixEntries[backwardsPrefixIndex] ?? null;
    }
    while (!officialDone) {
      if (officialIndex < officialEntries.length) return officialEntries[officialIndex] ?? null;
      if (officialBatch) {
        officialCursor = officialBatch.nextCursor;
        officialDone = officialCursor === null;
        officialBatch = null;
        officialEntries = [];
        officialIndex = 0;
        officialBatchToken = undefined;
        if (officialDone) return null;
      }
      if (officialRequestCount >= MAX_OFFICIAL_PAGE_REQUESTS) return null;
      officialBatchStart = officialCursor;
      const fetchLimit =
        pendingOfficialSkip > 0
          ? Math.min(MAX_OFFICIAL_FETCH_LIMIT, Math.max(1, query.limit) + pendingOfficialSkip)
          : Math.max(1, query.limit);
      const page = await requestOfficial(officialCursor, fetchLimit, "page");
      if (page.nextCursor !== null && page.nextCursor === officialCursor)
        throw new Error("Official thread/list pagination did not advance");
      officialBatch = page;
      officialEntries = page.data.map((thread) => officialThreadListEntry(thread, externalSortKey));
      officialBatchToken = undefined;
      if (pendingOfficialSkip > 0) {
        if (officialEntries.length <= pendingOfficialSkip) {
          pendingOfficialSkip -= officialEntries.length;
          officialIndex = officialEntries.length;
          if (page.nextCursor === null) {
            officialDone = true;
            pendingOfficialSkip = 0;
            return null;
          }
          continue;
        }
        const landedSkip = pendingOfficialSkip;
        officialIndex = landedSkip;
        pendingOfficialSkip = 0;
        if (firstOfficialBackwardsCursor === undefined) {
          firstOfficialBackwardsCursor = page.backwardsCursor;
          firstOfficialBackwardsPrefix = {
            cursor: officialBatchStart,
            count: landedSkip,
            ...(effectiveStateDbOnly !== undefined ? { useStateDbOnly: effectiveStateDbOnly } : {}),
          };
          if (input.officialRemainderCache) {
            officialBatchToken = input.officialRemainderCache.put({
              queryFingerprint: query.queryFingerprint,
              sortDirection: query.sortDirection,
              batchStart: officialBatchStart,
              useStateDbOnly: effectiveStateDbOnly,
              entries: officialEntries,
              nextCursor: page.nextCursor,
              backwardsCursor: page.backwardsCursor,
            });
            firstOfficialBatchTokenForBackwards = officialBatchToken;
          }
        }
      } else {
        officialIndex = 0;
        if (firstOfficialBackwardsCursor === undefined) {
          firstOfficialBackwardsCursor = page.backwardsCursor;
        }
        if (officialEntries.length === 0) {
          if (page.nextCursor === null) {
            officialDone = true;
            return null;
          }
          officialCursor = page.nextCursor;
          officialBatch = null;
        }
      }
    }
    return null;
  };

  const advanceOfficial = (): void => {
    if (backwardsPrefixEntries && backwardsPrefixIndex < backwardsPrefixEntries.length) {
      backwardsPrefixIndex += 1;
    } else {
      officialIndex += 1;
    }
  };

  const output: ThreadListEntry[] = [];
  let lastExternalAnchor = start.externalAnchor;
  while (output.length < query.limit) {
    const external = externalPage.data[externalIndex] ?? null;
    let official = await ensureOfficial();
    while (
      official &&
      (externalIds.has(String(official.thread.id)) ||
        isShadowedOfficialThread(input.officialImportTimes, official.thread))
    ) {
      advanceOfficial();
      official = await ensureOfficial();
    }
    // Unknown native rows can sort before the next external row. Resume both sources in order.
    if (!official && (!officialDone || !backwardsPrefixLoaded || !external)) break;
    if (
      external &&
      (!official || compareThreadListEntries(external, official, query.sortDirection) <= 0)
    ) {
      output.push(external);
      externalIndex += 1;
      lastExternalAnchor = externalAnchor(external);
    } else if (official) {
      output.push(official);
      advanceOfficial();
    }
  }

  let nextOfficialCursor = officialCursor;
  let nextOfficialDone = officialDone;
  let nextOfficialSkip: number | undefined;
  let nextOfficialBatchToken: string | undefined;
  let nextOfficialBackwardsPrefix: HostThreadListBackwardsPrefix | undefined;

  const remainingBackwardsPrefix = !backwardsPrefixLoaded
    ? backwardsPrefixCount
    : backwardsPrefixEntries
      ? Math.max(0, backwardsPrefixEntries.length - backwardsPrefixIndex)
      : 0;

  if (remainingBackwardsPrefix > 0) {
    nextOfficialBackwardsPrefix = {
      cursor: backwardsPrefixCursor,
      count: remainingBackwardsPrefix,
      ...(backwardsPrefixStateDbOnly !== undefined
        ? { useStateDbOnly: backwardsPrefixStateDbOnly }
        : {}),
    };
    nextOfficialBatchToken = backwardsPrefixCacheToken;
  } else {
    const finalOfficialBatch = officialBatch as OfficialThreadListPage | null;
    if (finalOfficialBatch && !officialDone) {
      if (officialIndex < officialEntries.length) {
        nextOfficialCursor = officialBatchStart;
        nextOfficialSkip = officialIndex > 0 ? officialIndex : undefined;
        nextOfficialDone = false;
        if (input.officialRemainderCache) {
          nextOfficialBatchToken =
            officialBatchToken ??
            input.officialRemainderCache.put({
              queryFingerprint: query.queryFingerprint,
              sortDirection: query.sortDirection,
              batchStart: officialBatchStart,
              useStateDbOnly: effectiveStateDbOnly,
              entries: officialEntries,
              nextCursor: finalOfficialBatch.nextCursor,
              backwardsCursor: finalOfficialBatch.backwardsCursor,
            });
        }
      } else {
        nextOfficialCursor = finalOfficialBatch.nextCursor;
        nextOfficialDone = nextOfficialCursor === null;
      }
    } else if (!officialDone && pendingOfficialSkip > 0) {
      nextOfficialSkip = pendingOfficialSkip;
    }
  }

  const externalRemaining =
    externalIndex < externalPage.data.length ||
    externalPage.hasMore ||
    (query.limit === 0 && !start.externalDone);
  const officialRemaining = !nextOfficialDone || nextOfficialBackwardsPrefix !== undefined;
  const hasMore = externalRemaining || officialRemaining;
  const nextCursor = hasMore
    ? cursorValue({
        query,
        direction: query.sortDirection,
        officialCursor: nextOfficialCursor,
        officialDone: nextOfficialDone,
        officialSkip: nextOfficialSkip,
        officialBatchToken: nextOfficialBatchToken,
        officialBackwardsPrefix: nextOfficialBackwardsPrefix,
        officialStateDbOnly: officialRemaining ? effectiveStateDbOnly : undefined,
        externalAnchor: lastExternalAnchor,
        externalDone: !externalRemaining,
      })
    : null;

  const first = output[0];
  const backwardsAnchor = first
    ? {
        timestamp: first.timestamp,
        threadId: first.source === "external" ? String(first.thread.id) : OFFICIAL_TIE_ANCHOR,
      }
    : null;
  const backwardsCursor = first
    ? start.officialBackwardsPrefix !== undefined
      ? cursorValue({
          query,
          direction: opposite(query.sortDirection),
          officialCursor: start.officialBackwardsPrefix.cursor,
          officialDone: false,
          officialSkip: start.officialBackwardsPrefix.count,
          officialBatchToken: backwardsPrefixCacheToken,
          officialStateDbOnly: backwardsPrefixStateDbOnly,
          externalAnchor: backwardsAnchor,
          externalDone: false,
        })
      : cursorValue({
          query,
          direction: opposite(query.sortDirection),
          officialCursor: firstOfficialBackwardsCursor ?? null,
          officialDone: firstOfficialBackwardsCursor == null,
          officialBackwardsPrefix: firstOfficialBackwardsPrefix,
          officialBatchToken: firstOfficialBackwardsPrefix
            ? firstOfficialBatchTokenForBackwards
            : undefined,
          externalAnchor: backwardsAnchor,
          externalDone: false,
        })
    : null;

  return {
    data: output.map((entry) => entry.thread),
    nextCursor,
    backwardsCursor,
  };
}
