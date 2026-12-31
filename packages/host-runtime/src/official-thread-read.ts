import type { JsonObject } from "@codexhost/protocol-core";

import {
  DEFAULT_DELEGATION_TURN_COUNT,
  resolveDelegationTurnRange,
  validateReadOptions,
} from "./delegation-snapshot.js";
import type { ThreadReadInput } from "./delegation-types.js";
import { NATIVE_ASYNC_QUESTION_WINDOW } from "./native-async-questions.js";
import { MAX_OFFICIAL_PAGE_REQUESTS } from "./thread-list-aggregator.js";

const OFFICIAL_TURN_PAGE_SIZE = 100;

/** Native Codex uses descriptive JSON-RPC errors for missing Threads. */
export function isOfficialThreadMissing(message: unknown): boolean {
  return (
    typeof message === "string" &&
    /no rollout found for thread id|thread not found|invalid thread id/i.test(message)
  );
}

const object = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// Aborted preparation can leave a Turn without the initial developer context.
export async function hasCompletedOfficialTurn(
  request: (method: string, params: JsonObject) => Promise<JsonObject>,
  threadId: string,
): Promise<boolean> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const { result } = await request("thread/turns/list", {
      threadId,
      limit: 20,
      sortDirection: "asc",
      itemsView: "notLoaded",
      ...(cursor ? { cursor } : {}),
    });
    if (!object(result) || !Array.isArray(result.data))
      throw new Error("Could not verify native Role Thread history");
    for (const turn of result.data) {
      const status = object(turn) ? turn.status : undefined;
      if (status === "completed") return true;
      if (status !== "interrupted" && status !== "failed" && status !== "inProgress")
        throw new Error("Invalid native Role Turn status");
    }
    if (result.nextCursor == null) return false;
    if (typeof result.nextCursor !== "string" || !result.nextCursor || seen.has(result.nextCursor))
      throw new Error("Invalid native Role history cursor");
    cursor = result.nextCursor;
    seen.add(cursor);
  }
}

/**
 * Read an official Thread's status and only its newest Turn headers without pulling
 * full Turn item payloads (multi-megabyte multimodal rollouts) across JSON-RPC stdio.
 * Falls back to `thread/read { includeTurns: true }` only when `thread/turns/list` is
 * unavailable/malformed or an ephemeral Thread requires Turn inspection.
 */
export async function readOfficialThreadWithRecentTurns(
  request: (method: string, params: JsonObject) => Promise<JsonObject>,
  threadId: string,
  options: { readonly turnLimit: number; readonly includeIdleTurns?: boolean },
): Promise<JsonObject> {
  const light = await request("thread/read", {
    threadId,
    includeTurns: false,
  });
  if (object(light.error) || !object(light.result)) return light;
  const thread = object(light.result.thread) ? light.result.thread : null;
  if (!thread) return light;
  const existingTurns = Array.isArray(thread.turns) ? thread.turns : [];
  const statusType = object(thread.status) ? thread.status.type : undefined;
  if (
    existingTurns.length > 0 ||
    statusType === undefined ||
    (statusType === "notLoaded" && options.includeIdleTurns !== true)
  ) {
    return light;
  }
  const needsRecentTurns =
    statusType === "active" ||
    statusType === "systemError" ||
    (options.includeIdleTurns === true && (statusType === "idle" || statusType === "notLoaded"));
  if (!needsRecentTurns || options.turnLimit <= 0) {
    return light;
  }
  if (thread.ephemeral === true) {
    return request("thread/read", { threadId, includeTurns: true });
  }
  const page = await request("thread/turns/list", {
    threadId,
    limit: options.turnLimit,
    sortDirection: "desc",
    itemsView: "notLoaded",
  });
  if (object(page.error)) {
    const message = typeof page.error.message === "string" ? page.error.message : "";
    if (message.includes("is not materialized yet")) {
      return light;
    }
    if (isOfficialThreadMissing(message)) {
      return page;
    }
    return request("thread/read", { threadId, includeTurns: true });
  }
  if (!object(page.result) || !Array.isArray(page.result.data)) {
    return request("thread/read", { threadId, includeTurns: true });
  }
  const descTurns = page.result.data.filter((turn): turn is JsonObject => object(turn));
  const ascTurns = descTurns.slice().reverse();
  return withThreadTurns(light, thread, ascTurns);
}

export interface OfficialDelegationMessageReadOptions {
  readonly from?: number;
  readonly to?: number;
  /** Minimum newest Turns to keep with full items (for latest Turn + async question window). */
  readonly newestFullTurnCount?: number;
}

type OfficialTurnsPageResult =
  | { readonly kind: "page"; readonly turns: JsonObject[]; readonly nextCursor: string | null }
  | { readonly kind: "notMaterialized" }
  | { readonly kind: "error"; readonly reply: JsonObject }
  | { readonly kind: "fallback" };

function withThreadTurns(light: JsonObject, thread: JsonObject, turns: JsonObject[]): JsonObject {
  const lightResult = object(light.result) ? light.result : {};
  return {
    ...light,
    result: {
      ...lightResult,
      thread: {
        ...thread,
        turns,
      },
    },
  };
}

function isFullTurn(turn: JsonObject): boolean {
  if (turn.itemsView !== undefined && turn.itemsView !== null && turn.itemsView !== "full") {
    return false;
  }
  return Array.isArray(turn.items);
}

async function fetchOfficialTurnsPage(
  request: (method: string, params: JsonObject) => Promise<JsonObject>,
  threadId: string,
  options: {
    readonly limit: number;
    readonly cursor?: string;
    readonly itemsView: "notLoaded" | "full";
  },
): Promise<OfficialTurnsPageResult> {
  const reply = await request("thread/turns/list", {
    threadId,
    limit: options.limit,
    sortDirection: "desc",
    itemsView: options.itemsView,
    ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
  });
  if (object(reply.error)) {
    const message = typeof reply.error.message === "string" ? reply.error.message : "";
    if (isOfficialThreadMissing(message)) {
      return { kind: "error", reply };
    }
    if (options.cursor === undefined && message.includes("is not materialized yet")) {
      return { kind: "notMaterialized" };
    }
    return { kind: "fallback" };
  }
  if (!object(reply.result) || !Array.isArray(reply.result.data)) {
    return { kind: "fallback" };
  }
  if (!reply.result.data.every(object)) {
    return { kind: "fallback" };
  }
  const turns = reply.result.data;
  if (options.itemsView === "full" && !turns.every(isFullTurn)) {
    return { kind: "fallback" };
  }
  const rawNextCursor = reply.result.nextCursor;
  if (rawNextCursor === undefined || rawNextCursor === null) {
    return { kind: "page", turns, nextCursor: null };
  }
  if (turns.length === 0 || typeof rawNextCursor !== "string" || rawNextCursor.length === 0) {
    return { kind: "fallback" };
  }
  return { kind: "page", turns, nextCursor: rawNextCursor };
}

/**
 * Read an official Thread for `thread read --view messages` without pulling the full rollout via
 * `thread/read { includeTurns: true }`: fetches metadata with `includeTurns: false`, loads full
 * items only for the newest window + requested `[from, to]` range, and counts older Turns with
 * lightweight `itemsView: "notLoaded"` pages so `totalTurns` and absolute 1-based Turn numbers
 * match a full read. Falls back to `thread/read { includeTurns: true }` only when the Thread is
 * ephemeral or `thread/turns/list` is unavailable/inconsistent.
 */
export async function readOfficialThreadForDelegationMessages(
  request: (method: string, params: JsonObject) => Promise<JsonObject>,
  threadId: string,
  options: OfficialDelegationMessageReadOptions = {},
): Promise<JsonObject> {
  validateReadOptions({
    threadId,
    view: "messages",
    ...(options.from !== undefined ? { from: options.from } : {}),
    ...(options.to !== undefined ? { to: options.to } : {}),
  });
  const fallbackFullRead = () => request("thread/read", { threadId, includeTurns: true });
  let light = await request("thread/read", {
    threadId,
    includeTurns: false,
  });
  if (object(light.error) || !object(light.result)) return light;
  let thread = object(light.result.thread) ? light.result.thread : null;
  if (!thread) return light;
  if (
    Array.isArray(thread.turns) &&
    thread.turns.length > 0 &&
    thread.turns.every((turn): turn is JsonObject => object(turn) && isFullTurn(turn))
  ) {
    return light;
  }
  if (thread.ephemeral === true) {
    return fallbackFullRead();
  }

  const explicitRange = options.from !== undefined || options.to !== undefined;
  const minNewestFull = Math.max(1, options.newestFullTurnCount ?? 1);
  const initialFullTarget = explicitRange
    ? minNewestFull
    : Math.max(DEFAULT_DELEGATION_TURN_COUNT, minNewestFull);

  const descTurns: JsonObject[] = [];
  const seenTurnIds = new Set<string>();
  const recordUniqueTurnIds = (turns: readonly JsonObject[]): boolean => {
    for (const turn of turns) {
      if (typeof turn.id === "string" && turn.id.length > 0) {
        if (seenTurnIds.has(turn.id)) return false;
        seenTurnIds.add(turn.id);
      }
    }
    return true;
  };
  let fullDescCount = 0;
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  let pageRequests = 0;

  while (descTurns.length < initialFullTarget) {
    if (pageRequests >= MAX_OFFICIAL_PAGE_REQUESTS) return fallbackFullRead();
    pageRequests += 1;
    const page = await fetchOfficialTurnsPage(request, threadId, {
      limit: Math.min(OFFICIAL_TURN_PAGE_SIZE, initialFullTarget - descTurns.length),
      ...(cursor !== undefined ? { cursor } : {}),
      itemsView: "full",
    });
    if (page.kind === "error") return page.reply;
    if (page.kind === "notMaterialized") return withThreadTurns(light, thread, []);
    if (page.kind === "fallback") return fallbackFullRead();
    if (!recordUniqueTurnIds(page.turns)) return fallbackFullRead();
    descTurns.push(...page.turns);
    fullDescCount = descTurns.length;
    if (page.nextCursor === null) {
      cursor = undefined;
      break;
    }
    if (seenCursors.has(page.nextCursor)) return fallbackFullRead();
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  // Refresh lightweight metadata once if a loaded idle Thread gained an inProgress Turn
  // between the initial metadata read and the newest Turn page.
  const latestTurnStatus = descTurns[0]?.status;
  if (
    object(thread.status) &&
    thread.status.type === "idle" &&
    (latestTurnStatus === "inProgress" || latestTurnStatus === "running")
  ) {
    const refreshed = await request("thread/read", { threadId, includeTurns: false });
    if (object(refreshed.error)) return refreshed;
    if (object(refreshed.result) && object(refreshed.result.thread)) {
      light = refreshed;
      thread = refreshed.result.thread;
    }
  }

  const headerPages: Array<{
    readonly cursor: string;
    readonly descStart: number;
    readonly count: number;
  }> = [];
  while (cursor !== undefined) {
    if (pageRequests >= MAX_OFFICIAL_PAGE_REQUESTS) return fallbackFullRead();
    pageRequests += 1;
    const pageCursor = cursor;
    const page = await fetchOfficialTurnsPage(request, threadId, {
      limit: OFFICIAL_TURN_PAGE_SIZE,
      cursor: pageCursor,
      itemsView: "notLoaded",
    });
    if (page.kind === "error") return page.reply;
    if (page.kind === "fallback" || page.kind === "notMaterialized") return fallbackFullRead();
    if (!recordUniqueTurnIds(page.turns)) return fallbackFullRead();
    if (page.turns.length > 0) {
      headerPages.push({
        cursor: pageCursor,
        descStart: descTurns.length,
        count: page.turns.length,
      });
      descTurns.push(...page.turns);
    }
    if (page.nextCursor === null) {
      cursor = undefined;
      break;
    }
    if (seenCursors.has(page.nextCursor)) return fallbackFullRead();
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  const totalTurns = descTurns.length;
  const range = resolveDelegationTurnRange(totalTurns, options);
  if (range.from !== null && range.to !== null) {
    const missingFrom = range.from;
    const missingTo = Math.min(range.to, totalTurns - fullDescCount);
    if (missingFrom <= missingTo) {
      const missingDescStart = totalTurns - missingTo;
      const missingDescEnd = totalTurns - missingFrom;
      const missingCount = missingDescEnd - missingDescStart + 1;
      const startPage = headerPages.find(
        (entry) =>
          missingDescStart >= entry.descStart && missingDescStart < entry.descStart + entry.count,
      );
      if (!startPage) return fallbackFullRead();

      let fetchCursor = startPage.cursor;
      const seenFetchCursors = new Set<string>([fetchCursor]);
      let fetchRequests = 0;
      let remainingSkip = missingDescStart - startPage.descStart;

      while (remainingSkip > 0) {
        if (fetchRequests >= MAX_OFFICIAL_PAGE_REQUESTS) return fallbackFullRead();
        fetchRequests += 1;
        const page = await fetchOfficialTurnsPage(request, threadId, {
          limit: Math.min(OFFICIAL_TURN_PAGE_SIZE, remainingSkip),
          cursor: fetchCursor,
          itemsView: "notLoaded",
        });
        if (page.kind === "error") return page.reply;
        if (page.kind === "fallback" || page.kind === "notMaterialized") return fallbackFullRead();
        if (page.turns.length > remainingSkip) return fallbackFullRead();
        remainingSkip -= page.turns.length;
        if (page.nextCursor === null || seenFetchCursors.has(page.nextCursor)) {
          return fallbackFullRead();
        }
        seenFetchCursors.add(page.nextCursor);
        fetchCursor = page.nextCursor;
      }

      const loadedFull: JsonObject[] = [];
      while (loadedFull.length < missingCount) {
        if (fetchRequests >= MAX_OFFICIAL_PAGE_REQUESTS) return fallbackFullRead();
        fetchRequests += 1;
        const page = await fetchOfficialTurnsPage(request, threadId, {
          limit: Math.min(OFFICIAL_TURN_PAGE_SIZE, missingCount - loadedFull.length),
          cursor: fetchCursor,
          itemsView: "full",
        });
        if (page.kind === "error") return page.reply;
        if (page.kind === "fallback" || page.kind === "notMaterialized") return fallbackFullRead();
        loadedFull.push(...page.turns);
        if (loadedFull.length >= missingCount) break;
        if (page.nextCursor === null || seenFetchCursors.has(page.nextCursor)) {
          return fallbackFullRead();
        }
        seenFetchCursors.add(page.nextCursor);
        fetchCursor = page.nextCursor;
      }

      for (let offset = 0; offset < missingCount; offset += 1) {
        const expected = descTurns[missingDescStart + offset];
        const loaded = loadedFull[offset];
        if (!loaded || expected?.id !== loaded.id) {
          return fallbackFullRead();
        }
        descTurns[missingDescStart + offset] = loaded;
      }
    }
  }

  return withThreadTurns(light, thread, descTurns.slice().reverse());
}

export async function readOfficialDelegationThread(
  request: (method: string, params: JsonObject) => Promise<JsonObject>,
  threadId: string,
  input?: Pick<ThreadReadInput, "view" | "from" | "to" | "watchTurnIds">,
  newestFullTurnCount = NATIVE_ASYNC_QUESTION_WINDOW,
): Promise<JsonObject> {
  if (input?.view === "messages" && !input.watchTurnIds?.length) {
    return readOfficialThreadForDelegationMessages(request, threadId, {
      ...(input.from !== undefined ? { from: input.from } : {}),
      ...(input.to !== undefined ? { to: input.to } : {}),
      newestFullTurnCount,
    });
  }
  return request("thread/read", {
    threadId,
    includeTurns: true,
  });
}
