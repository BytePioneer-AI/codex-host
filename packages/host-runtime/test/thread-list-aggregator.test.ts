import type { StoredThreadRecordV1 } from "@codexhost/mapping-store";
import {
  decodeHostThreadListCursor,
  decodeThreadListRequest,
  type JsonObject,
  type OfficialThreadListPage,
} from "@codexhost/protocol-core";
import {
  harnessIdSchema,
  hostThreadIdSchema,
  nativeSessionRefSchema,
} from "@codexhost/shared-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  aggregateThreadList,
  OfficialThreadListError,
  OfficialThreadListRemainderCache,
  officialThreadListPageFromResponse,
} from "../src/thread-list-aggregator.js";
import { ThreadListTiming } from "../src/thread-list-timing.js";

afterEach(() => vi.unstubAllEnvs());

const harnessId = harnessIdSchema.parse("pi");

function external(id: string, timestamp: number): StoredThreadRecordV1 {
  const hostThreadId = hostThreadIdSchema.parse(id);
  const date = new Date(timestamp * 1_000).toISOString();
  return {
    formatVersion: 1,
    revision: 1,
    hostThreadId,
    createRequestId: `create-${id}`,
    harnessId,
    state: "ready",
    nativeSessionRef: nativeSessionRefSchema.parse({
      harnessId,
      nativeSessionId: `native-${id}`,
      formatVersion: 1,
    }),
    cwd: "/workspace",
    title: id,
    archived: false,
    transportModelId: "codexhost/pi-native",
    ephemeral: false,
    historyMode: "legacy",
    turnMappings: [],
    createdAt: date,
    updatedAt: date,
  };
}

function official(id: string, timestamp: number): JsonObject {
  return { id, createdAt: timestamp, updatedAt: timestamp, recencyAt: timestamp };
}

function query(params: JsonObject) {
  const decoded = decodeThreadListRequest({ id: 1, method: "thread/list", params });
  if (!decoded) throw new Error("Expected list query");
  return decoded;
}

function officialSource(rows: JsonObject[]) {
  const calls: JsonObject[] = [];
  const request = async (params: JsonObject): Promise<OfficialThreadListPage> => {
    calls.push(params);
    const offset = typeof params.cursor === "string" ? Number(params.cursor) : 0;
    const limit = typeof params.limit === "number" ? params.limit : 25;
    const data = rows.slice(offset, offset + limit);
    return {
      data,
      nextCursor: offset + data.length < rows.length ? String(offset + data.length) : null,
      backwardsCursor: data.length > 0 ? String(Math.max(0, offset - limit)) : null,
    };
  };
  return { calls, request };
}

function directionalOfficialSource(rowsAscending: JsonObject[]) {
  return async (params: JsonObject): Promise<OfficialThreadListPage> => {
    const direction = params.sortDirection === "asc" ? "asc" : "desc";
    const ordered = direction === "asc" ? rowsAscending : [...rowsAscending].reverse();
    const cursor = typeof params.cursor === "string" ? params.cursor : `${direction}:0`;
    const [cursorDirection, offsetText] = cursor.split(":");
    if (cursorDirection !== direction) throw new Error("Official cursor direction mismatch");
    const offset = Number(offsetText);
    const limit = typeof params.limit === "number" ? params.limit : 25;
    const data = ordered.slice(offset, offset + limit);
    const oppositeDirection = direction === "asc" ? "desc" : "asc";
    return {
      data,
      nextCursor:
        offset + data.length < ordered.length ? `${direction}:${offset + data.length}` : null,
      backwardsCursor: data.length > 0 ? `${oppositeDirection}:${ordered.length - offset}` : null,
    };
  };
}

describe("aggregated Thread list", () => {
  it("paginates shared and local external Threads together, keeping shared live status", async () => {
    const records = [external("local", 4), external("shared", 2)];
    const sharedThreads = [
      { ...official("shared", 5), status: { type: "active" } },
      official("shared-old", 1),
    ];
    const source = officialSource([official("native", 3)]);
    let cursor: string | null = null;
    const rows: JsonObject[] = [];
    do {
      const page = await aggregateThreadList({
        query: query({ cursor, limit: 1 }),
        records,
        sharedThreads,
        runtimeFor: () => null,
        requestOfficialPage: source.request,
      });
      rows.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    expect(rows.map((row) => row.id)).toEqual(["shared", "local", "native", "shared-old"]);
    expect(rows[0]).toMatchObject({ status: { type: "active" } });
  });
  it("paginates mixed Harness and native pages without cursor_repair prefix queries", async () => {
    const source = officialSource([
      official("official-5", 5),
      official("official-4", 4),
      official("official-2", 2),
      official("official-1", 1),
    ]);
    const records = [external("external-6", 6), external("external-3", 3)];
    const cache = new OfficialThreadListRemainderCache();
    const ids: unknown[] = [];
    let cursor: string | null = null;
    for (let index = 0; index < 4; index += 1) {
      const decoded = query({ cursor, limit: 2, sortDirection: "desc" });
      const page = await aggregateThreadList({
        query: decoded,
        records,
        officialRemainderCache: cache,
        runtimeFor: () => null,
        requestOfficialPage: source.request,
      });
      expect(decoded.limit).toBe(2);
      ids.push(...page.data.map((thread) => thread.id));
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    expect(ids).toEqual([
      "external-6",
      "official-5",
      "official-4",
      "external-3",
      "official-2",
      "official-1",
    ]);
    // Page 1 fetches [5, 4] (caches remainder [4]), Page 2 hits cache with 0 RPCs,
    // Page 3 fetches [2, 1]: only 2 official RPCs total and zero limit=1 cursor_repair calls.
    expect(source.calls).toHaveLength(2);
    expect(source.calls.filter((params) => params.limit === 1)).toHaveLength(0);
    expect(cursor).toBeNull();
  });

  it("skips untouched official import mirrors without breaking pagination", async () => {
    const source = officialSource([
      { ...official("mirror-5", 5), recencyAt: 5 },
      { ...official("continued-4", 4), recencyAt: 90 },
      { ...official("mirror-3", 3), recencyAt: 3 },
      { ...official("native-2", 2), section: { id: "custom" } },
    ]);
    const officialImportTimes = new Map([
      ["mirror-5", 10],
      ["continued-4", 10],
      ["mirror-3", 10],
      ["native-2", 10],
    ]);
    const ids: unknown[] = [];
    let cursor: string | null = null;
    do {
      const page = await aggregateThreadList({
        query: query({ cursor, limit: 1, sortDirection: "desc" }),
        records: [],
        officialImportTimes,
        runtimeFor: () => null,
        requestOfficialPage: source.request,
      });
      ids.push(...page.data.map((thread) => thread.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(ids).toEqual(["continued-4", "native-2"]);
  });

  it("resumes after a bounded mirror-only scan without misordering external rows", async () => {
    const mirrors = Array.from({ length: 257 }, (_, i) => official(`mirror-${i}`, 500 - i));
    const source = officialSource([...mirrors, official("native", 2)]);
    const input = {
      records: [external("external", 1)],
      officialImportTimes: new Map(mirrors.map((row) => [String(row.id), 500])),
      runtimeFor: () => null,
      requestOfficialPage: source.request,
    };
    const ids: unknown[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 4; i++) {
      const page = await aggregateThreadList({ ...input, query: query({ limit: 1, cursor }) });
      ids.push(...page.data.map((row) => row.id));
      cursor = page.nextCursor;
      if (cursor === null) break;
    }
    expect(cursor).toBeNull();
    expect(ids).toEqual(["native", "external"]);
  });

  it("records failed official calls without logging their error payload or masking failures", async () => {
    vi.stubEnv("CODEXHOST_TRACE_SESSION_LIST", "1");
    let now = 0;
    const timing = new ThreadListTiming(() => now);
    const decoded = query({ limit: 200, archived: true });
    const failure = new Error("private upstream details");
    await expect(
      aggregateThreadList({
        query: decoded,
        records: [],
        runtimeFor: () => null,
        timing,
        requestOfficialPage: async () => {
          now += 12;
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    const lines: string[] = [];
    timing.report("failed-page", decoded, false, (line) => lines.push(line));
    expect(JSON.parse(lines[0]?.slice("[thread/list] ".length) ?? "")).toMatchObject({
      ok: false,
      archived: true,
      stages: { official_page: { ms: 12, calls: 1, maxMs: 12 } },
      officialCalls: [{ kind: "page", ms: 12, rows: 0, ok: false }],
    });
    expect(lines[0]).not.toContain("private upstream details");
    expect(() =>
      timing.report("failed-page", decoded, false, () => {
        throw new Error("log unavailable");
      }),
    ).not.toThrow();
  });

  it("terminates after an empty final official page", async () => {
    const source = officialSource([]);
    const page = await aggregateThreadList({
      query: query({ limit: 100, sortDirection: "desc" }),
      records: [],
      runtimeFor: () => null,
      requestOfficialPage: source.request,
    });

    expect(page).toMatchObject({ data: [], nextCursor: null, backwardsCursor: null });
    expect(source.calls).toHaveLength(1);
  });

  it("avoids cursor_repair on partially consumed official batches and reuses cached remainders", async () => {
    vi.stubEnv("CODEXHOST_TRACE_SESSION_LIST", "1");
    const source = officialSource([official("official-5", 5), official("official-3", 3)]);
    const cache = new OfficialThreadListRemainderCache();
    const decoded = query({ limit: 2, sortKey: "created_at", sortDirection: "desc" });
    let now = 0;
    const timing = new ThreadListTiming(() => now);
    const page = await aggregateThreadList({
      query: decoded,
      records: [external("external-4", 4)],
      officialRemainderCache: cache,
      runtimeFor: () => null,
      timing,
      requestOfficialPage: async (params) => {
        now += 20;
        return source.request(params);
      },
    });
    const lines: string[] = [];
    timing.report("timed-page", decoded, true, (line) => lines.push(line));
    const log = JSON.parse(lines[0]?.slice("[thread/list] ".length) ?? "");
    expect(log).toMatchObject({
      ok: true,
      totalMs: 20,
      hasCursor: false,
      stages: {
        external: { calls: 1 },
        official_page: { ms: 20, calls: 1, maxMs: 20 },
      },
      officialCalls: [{ kind: "page", limit: 2, hasCursor: false, ms: 20, rows: 2, ok: true }],
    });
    expect(log.stages).not.toHaveProperty("official_cursor_repair");
    expect(lines[0]).not.toMatch(/official-5|external-4|workspace/);
    expect(page.data.map((row) => row.id)).toEqual(["official-5", "external-4"]);
    expect(source.calls).toEqual([expect.objectContaining({ cursor: null, limit: 2 })]);
    if (!page.nextCursor) throw new Error("Expected an aggregated next cursor");
    const cursor = decodeHostThreadListCursor(page.nextCursor, {
      queryFingerprint: decoded.queryFingerprint,
      sortDirection: "desc",
    });
    expect(cursor).toMatchObject({
      officialCursor: null,
      officialSkip: 1,
      officialBatchToken: expect.any(String),
      externalAnchor: { threadId: "external-4" },
    });

    const page2Timing = new ThreadListTiming(() => now);
    const page2 = await aggregateThreadList({
      query: query({
        cursor: page.nextCursor,
        limit: 2,
        sortKey: "created_at",
        sortDirection: "desc",
      }),
      records: [external("external-4", 4)],
      officialRemainderCache: cache,
      runtimeFor: () => null,
      timing: page2Timing,
      requestOfficialPage: source.request,
    });
    expect(page2.data.map((row) => row.id)).toEqual(["official-3"]);
    expect(page2.nextCursor).toBeNull();
    // Served completely from the remainder cache with 0 additional official RPCs.
    expect(source.calls).toHaveLength(1);
    expect(page2Timing.counts.officialCacheHits).toBe(1);
  });

  it("falls back cleanly via officialSkip when the remainder cache expires or is invalidated", async () => {
    let clock = 1_000;
    const cache = new OfficialThreadListRemainderCache({ ttlMs: 5_000, now: () => clock });
    const rows = [
      official("official-5", 5),
      official("official-4", 4),
      official("official-2", 2),
      official("official-1", 1),
    ];
    const records = [external("external-6", 6), external("external-3", 3)];
    const source = officialSource(rows);
    const first = await aggregateThreadList({
      query: query({ limit: 2, sortDirection: "desc" }),
      records,
      officialRemainderCache: cache,
      runtimeFor: () => null,
      requestOfficialPage: source.request,
    });
    expect(first.data.map((r) => r.id)).toEqual(["external-6", "official-5"]);
    // Advance clock past TTL so Page 2 must fall back via officialSkip.
    clock += 10_000;
    const ids: unknown[] = [...first.data.map((r) => r.id)];
    let cursor = first.nextCursor;
    while (cursor) {
      const next = await aggregateThreadList({
        query: query({ cursor, limit: 2, sortDirection: "desc" }),
        records,
        officialRemainderCache: cache,
        runtimeFor: () => null,
        requestOfficialPage: source.request,
      });
      ids.push(...next.data.map((r) => r.id));
      cursor = next.nextCursor;
      cache.invalidate();
    }
    expect(ids).toEqual([
      "external-6",
      "official-5",
      "official-4",
      "external-3",
      "official-2",
      "official-1",
    ]);
    expect(source.calls.filter((params) => params.limit === 1)).toHaveLength(0);
  });

  it("supports backwards pagination from a mid-batch cursor with both warm cache and cold fallback", async () => {
    const records = [external("external-6", 6), external("external-2", 2)];
    const officialRows = [
      official("official-1", 1),
      official("official-3", 3),
      official("official-5", 5),
    ];
    for (const warm of [true, false]) {
      const calls: JsonObject[] = [];
      const baseRequest = directionalOfficialSource(officialRows);
      const requestOfficialPage = async (params: JsonObject) => {
        calls.push(params);
        return baseRequest(params);
      };
      const cache = new OfficialThreadListRemainderCache();
      const first = await aggregateThreadList({
        query: query({ limit: 2, sortDirection: "desc" }),
        records,
        officialRemainderCache: cache,
        runtimeFor: () => null,
        requestOfficialPage,
      });
      if (!warm) cache.invalidate();
      const second = await aggregateThreadList({
        query: query({ limit: 2, sortDirection: "desc", cursor: first.nextCursor }),
        records,
        officialRemainderCache: cache,
        runtimeFor: () => null,
        requestOfficialPage,
      });
      expect(second.data.map((row) => row.id)).toEqual(["official-3", "external-2"]);
      if (!warm) cache.invalidate();
      const callsBeforeBackwards = calls.length;
      const backwards = await aggregateThreadList({
        query: query({ limit: 2, sortDirection: "asc", cursor: second.backwardsCursor }),
        records,
        officialRemainderCache: cache,
        runtimeFor: () => null,
        requestOfficialPage,
      });
      expect(backwards.data.map((row) => row.id)).toEqual(["official-5", "external-6"]);
      if (warm) {
        // Warm cache supplies official-5 directly; only 1 RPC checks beyond asc:3.
        expect(calls.length - callsBeforeBackwards).toBe(1);
      }
    }
  });

  it("enables auto useStateDbOnly only for eligible descending queries and preserves cursor mode", async () => {
    const source = officialSource([
      official("official-5", 5),
      official("official-4", 4),
      official("official-2", 2),
    ]);
    const records = [external("external-6", 6)];
    // Eligible: archived=false, desc, no searchTerm, useStateDbOnly omitted.
    const page1 = await aggregateThreadList({
      query: query({ limit: 2, sortDirection: "desc" }),
      records,
      autoStateDbOnly: true,
      runtimeFor: () => null,
      requestOfficialPage: source.request,
    });
    expect(source.calls[0]).toMatchObject({ useStateDbOnly: true });
    // Page 2 without cache keeps useStateDbOnly: true from cursor.
    const page2 = await aggregateThreadList({
      query: query({ cursor: page1.nextCursor, limit: 2, sortDirection: "desc" }),
      records,
      autoStateDbOnly: false,
      runtimeFor: () => null,
      requestOfficialPage: source.request,
    });
    expect(source.calls[1]).toMatchObject({ useStateDbOnly: true });
    // Cold backwards traversal preserves the prefix's original useStateDbOnly mode.
    await aggregateThreadList({
      query: query({ cursor: page2.backwardsCursor, limit: 2, sortDirection: "asc" }),
      records,
      autoStateDbOnly: false,
      runtimeFor: () => null,
      requestOfficialPage: source.request,
    });
    expect(source.calls[2]).toMatchObject({ sortDirection: "desc", useStateDbOnly: true });

    // Ineligible queries must never auto-inject useStateDbOnly.
    for (const ineligible of [
      { limit: 2, sortDirection: "asc" },
      { limit: 2, archived: true, sortDirection: "desc" },
      { limit: 2, searchTerm: "abc", sortDirection: "desc" },
      { limit: 2, sortDirection: "desc", useStateDbOnly: false },
    ] satisfies JsonObject[]) {
      const s = officialSource([official("o-1", 1)]);
      await aggregateThreadList({
        query: query(ineligible),
        records: [],
        autoStateDbOnly: true,
        runtimeFor: () => null,
        requestOfficialPage: s.request,
      });
      expect(s.calls[0]?.useStateDbOnly).not.toBe(true);
    }
  });

  it("falls back transparently when official rejects auto useStateDbOnly or state DB is empty with legacy rollouts", async () => {
    // 1. Parameter rejection (-32602) retries once without useStateDbOnly.
    const fallbackReasons: string[] = [];
    const calls1: JsonObject[] = [];
    const res1 = await aggregateThreadList({
      query: query({ limit: 2, sortDirection: "desc" }),
      records: [],
      autoStateDbOnly: true,
      onStateDbFallback: (reason) => fallbackReasons.push(reason),
      runtimeFor: () => null,
      requestOfficialPage: async (params) => {
        calls1.push(params);
        if (params.useStateDbOnly === true) {
          throw new OfficialThreadListError({
            code: -32602,
            message: "unknown field useStateDbOnly",
          });
        }
        return { data: [official("native-1", 10)], nextCursor: null, backwardsCursor: null };
      },
    });
    expect(res1.data.map((r) => r.id)).toEqual(["native-1"]);
    expect(calls1).toHaveLength(2);
    expect(calls1[0]?.useStateDbOnly).toBe(true);
    expect(calls1[1]).not.toHaveProperty("useStateDbOnly");
    expect(fallbackReasons).toEqual(["unsupported"]);

    // 2. Generic -32000 errors must NOT trigger a second retry.
    const calls2: JsonObject[] = [];
    await expect(
      aggregateThreadList({
        query: query({ limit: 2, sortDirection: "desc" }),
        records: [],
        autoStateDbOnly: true,
        runtimeFor: () => null,
        requestOfficialPage: async (params) => {
          calls2.push(params);
          throw new OfficialThreadListError({ code: -32000, message: "transient backend error" });
        },
      }),
    ).rejects.toThrow("transient backend error");
    expect(calls2).toHaveLength(1);

    // 3. Empty first page with legacy rollouts retries once without useStateDbOnly.
    const calls3: JsonObject[] = [];
    const reasons3: string[] = [];
    const res3 = await aggregateThreadList({
      query: query({ limit: 2, sortDirection: "desc" }),
      records: [],
      autoStateDbOnly: true,
      hasLegacyOfficialRollouts: async () => true,
      onStateDbFallback: (reason) => reasons3.push(reason),
      runtimeFor: () => null,
      requestOfficialPage: async (params) => {
        calls3.push(params);
        if (params.useStateDbOnly === true) {
          return { data: [], nextCursor: null, backwardsCursor: null };
        }
        return { data: [official("legacy-1", 5)], nextCursor: null, backwardsCursor: null };
      },
    });
    expect(res3.data.map((r) => r.id)).toEqual(["legacy-1"]);
    expect(calls3).toHaveLength(2);
    expect(reasons3).toEqual(["empty_with_legacy_rollouts"]);

    // 4. Empty first page WITHOUT legacy rollouts makes only 1 call.
    const calls4: JsonObject[] = [];
    const res4 = await aggregateThreadList({
      query: query({ limit: 2, sortDirection: "desc" }),
      records: [],
      autoStateDbOnly: true,
      hasLegacyOfficialRollouts: async () => false,
      runtimeFor: () => null,
      requestOfficialPage: async (params) => {
        calls4.push(params);
        return { data: [], nextCursor: null, backwardsCursor: null };
      },
    });
    expect(res4.data).toEqual([]);
    expect(calls4).toHaveLength(1);
  });

  it("paginates interleaved sources without duplicates or omissions", async () => {
    const records = [external("external-6", 6), external("external-2", 2)];
    const rows = [official("official-5", 5), official("official-3", 3), official("official-1", 1)];
    let cursor: string | null = null;
    const ids: unknown[] = [];
    for (let pageIndex = 0; pageIndex < 4; pageIndex += 1) {
      const source = officialSource(rows);
      const decoded = query({ limit: 2, sortDirection: "desc", cursor });
      const page = await aggregateThreadList({
        query: decoded,
        records,
        runtimeFor: () => null,
        requestOfficialPage: source.request,
      });
      ids.push(...page.data.map((row) => row.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(ids).toEqual(["external-6", "official-5", "official-3", "external-2", "official-1"]);
  });

  it("uses a backwards cursor with the opposite direction to return the prior page", async () => {
    const records = [external("external-6", 6), external("external-2", 2)];
    const requestOfficialPage = directionalOfficialSource([
      official("official-1", 1),
      official("official-3", 3),
      official("official-5", 5),
    ]);
    const firstQuery = query({ limit: 2, sortDirection: "desc" });
    const first = await aggregateThreadList({
      query: firstQuery,
      records,
      runtimeFor: () => null,
      requestOfficialPage,
    });
    if (!first.nextCursor) throw new Error("Expected a second aggregated page");
    const secondQuery = query({ limit: 2, sortDirection: "desc", cursor: first.nextCursor });
    const second = await aggregateThreadList({
      query: secondQuery,
      records,
      runtimeFor: () => null,
      requestOfficialPage,
    });
    expect(second.data.map((row) => row.id)).toEqual(["official-3", "external-2"]);
    if (!second.backwardsCursor) throw new Error("Expected a backwards cursor");
    const backwardsQuery = query({
      limit: 2,
      sortDirection: "asc",
      cursor: second.backwardsCursor,
    });
    const backwards = await aggregateThreadList({
      query: backwardsQuery,
      records,
      runtimeFor: () => null,
      requestOfficialPage,
    });
    expect(backwards.data.map((row) => row.id)).toEqual(["official-5", "external-6"]);
  });

  it("uses External-first source ties and suppresses duplicate owned IDs", async () => {
    const source = officialSource([official("owned", 5), official("official", 5)]);
    const page = await aggregateThreadList({
      query: query({ limit: 3 }),
      records: [external("owned", 5), external("external", 5)],
      runtimeFor: () => null,
      requestOfficialPage: source.request,
    });
    expect(page.data.map((row) => row.id)).toEqual(["external", "owned", "official"]);
  });

  it("encodes backwards cursors for the opposite direction without row content", async () => {
    const source = officialSource([official("official", 5)]);
    const decoded = query({ limit: 2, sortDirection: "desc" });
    const page = await aggregateThreadList({
      query: decoded,
      records: [external("private-title-not-in-cursor", 6)],
      runtimeFor: () => null,
      requestOfficialPage: source.request,
    });
    expect(page.backwardsCursor).not.toContain("private-title-not-in-cursor");
    if (!page.backwardsCursor) throw new Error("Expected an aggregated backwards cursor");
    expect(
      decodeHostThreadListCursor(page.backwardsCursor, {
        queryFingerprint: decoded.queryFingerprint,
        sortDirection: "asc",
      }).sortDirection,
    ).toBe("asc");
  });

  it("preserves official RPC errors and rejects malformed success responses", () => {
    expect(() =>
      officialThreadListPageFromResponse({
        id: "internal",
        error: { code: -32000, message: "bad" },
      }),
    ).toThrow("bad");
    expect(() =>
      officialThreadListPageFromResponse({ id: "internal", result: { data: [null] } }),
    ).toThrow("invalid");
    expect(() =>
      officialThreadListPageFromResponse({ id: "internal", error: { message: "no code" } }),
    ).toThrow("invalid");
  });
});
