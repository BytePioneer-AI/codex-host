import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkHostUpdate, getReleaseAnnouncement, opsStripApi } from "../src/client/api.ts";
import { clearGroupModelCatalogCache, groupsApi } from "../src/client/groups/api.ts";
import {
  clearSideChatModelCatalogCache,
  loadSideChatModelCatalog,
} from "../src/client/related-threads/related-threads-api.ts";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("Web slow RPC deduplication & short modelCatalog caching", () => {
  beforeEach(() => {
    clearGroupModelCatalogCache();
    clearSideChatModelCatalogCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    clearGroupModelCatalogCache();
    clearSideChatModelCatalogCache();
  });

  it("deduplicates concurrent read-only /api/ch/v1/rpc calls, respects caller AbortSignals, and bypasses dedupe on refresh/force", async () => {
    const signals: Array<AbortSignal | undefined> = [];
    const pending = Promise.withResolvers<Response>();
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      const parsed = JSON.parse(String(init?.body ?? "{}")) as {
        method?: string;
        params?: Record<string, unknown>;
      };
      if (parsed.params?.refresh === true || parsed.params?.force === true) {
        return Promise.resolve(
          jsonResponse({
            result: { harnessId: "pi", harnessName: "Pi", account: null, fresh: true },
          }),
        );
      }
      return pending.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const callerA = new AbortController();
    const callerB = new AbortController();
    const first = opsStripApi.inspectHarnessAccount("pi", callerA.signal);
    const second = opsStripApi.inspectHarnessAccount("pi", callerB.signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Explicit refresh bypasses in-flight read-only dedupe.
    const refreshed = await opsStripApi.inspectHarnessAccount(
      "pi",
      new AbortController().signal,
      true,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(refreshed.harnessId).toBe("pi");

    // Aborting caller A rejects A immediately without aborting caller B's shared fetch.
    callerA.abort();
    await expect(first).rejects.toThrow();
    expect(signals[0]?.aborted).toBe(false);

    pending.resolve(
      jsonResponse({
        result: { harnessId: "pi", harnessName: "Pi", account: null },
      }),
    );
    const resultB = await second;
    expect(resultB.harnessId).toBe("pi");

    // Aborting the sole caller aborts the underlying fetch immediately.
    const solePending = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce((_url: string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      return solePending.promise;
    });
    const sole = new AbortController();
    const announcement = getReleaseAnnouncement(sole.signal);
    sole.abort();
    await expect(announcement).rejects.toThrow();
    expect(signals.at(-1)?.aborted).toBe(true);

    // checkHostUpdate({ force: true }) bypasses dedupe.
    fetchMock.mockResolvedValue(jsonResponse({ result: { updateAvailable: false } }));
    await checkHostUpdate(new AbortController().signal, { force: true });
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("caches and deduplicates groupsApi.loadModelCatalog per host, bypasses on refresh, and recovers after offline error", async () => {
    const catalog = {
      groups: [{ id: "codex", name: "Codex", models: [{ id: "gpt-5.4", name: "GPT-5.4" }] }],
      routableProviders: ["codex"],
      failures: [],
      notInstalled: [],
    };
    const pending = Promise.withResolvers<Response>();
    let fetchCalls = 0;
    const fetchMock = vi.fn(() => {
      fetchCalls += 1;
      if (fetchCalls === 1) {
        return Promise.resolve(
          jsonResponse({
            result: { ok: false, error: { code: "remote/offline", message: "Peer offline" } },
          }),
        );
      }
      if (fetchCalls === 2) return pending.promise;
      return Promise.resolve(jsonResponse({ result: { ok: true, value: catalog } }));
    });
    vi.stubGlobal("fetch", fetchMock);

    // Offline failure is never cached: recovery works immediately once peer comes back online.
    await expect(groupsApi.loadModelCatalog("peer:alpha")).rejects.toThrow(/Peer offline/u);
    expect(fetchCalls).toBe(1);

    const a = groupsApi.loadModelCatalog("peer:alpha");
    const b = groupsApi.loadModelCatalog("peer:alpha");
    expect(fetchCalls).toBe(2);
    pending.resolve(jsonResponse({ result: { ok: true, value: catalog } }));
    const [resA, resB] = await Promise.all([a, b]);
    expect(resA).toEqual(catalog);
    expect(resB).toEqual(catalog);

    // Cached hit returns without another network call.
    const cached = await groupsApi.loadModelCatalog("peer:alpha");
    expect(cached).toEqual(catalog);
    expect(fetchCalls).toBe(2);

    // Manual refresh bypasses cache and updates it.
    const refreshed = await groupsApi.loadModelCatalog("peer:alpha", { refresh: true });
    expect(refreshed).toEqual(catalog);
    expect(fetchCalls).toBe(3);
  });

  it("deduplicates and caches loadSideChatModelCatalog while handling caller aborts", async () => {
    const pending = Promise.withResolvers<Response>();
    const signals: Array<AbortSignal | undefined> = [];
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      return pending.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const c1 = new AbortController();
    const c2 = new AbortController();
    const p1 = loadSideChatModelCatalog(c1.signal);
    const p2 = loadSideChatModelCatalog(c2.signal);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    c1.abort();
    await expect(p1).rejects.toThrow();
    expect(signals[0]?.aborted).toBe(false);

    const catalog = { groups: [{ id: "codex", name: "Codex", models: [] }] };
    pending.resolve(jsonResponse({ result: { ok: true, value: catalog } }));
    expect(await p2).toEqual(catalog);

    // Subsequent call hits the short TTL cache.
    expect(await loadSideChatModelCatalog()).toEqual(catalog);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("clearSideChatModelCatalogCache does not abort active callers and prevents stale responses from repopulating cache", async () => {
    const stalePending = Promise.withResolvers<Response>();
    const freshPending = Promise.withResolvers<Response>();
    const signals: Array<AbortSignal | undefined> = [];
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      signals.push(init?.signal ?? undefined);
      return signals.length === 1 ? stalePending.promise : freshPending.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const activeCaller = loadSideChatModelCatalog();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    clearSideChatModelCatalogCache();
    expect(signals[0]?.aborted).toBe(false);

    const staleCatalog = { groups: [{ id: "stale", name: "Stale", models: [] }] };
    stalePending.resolve(jsonResponse({ result: { ok: true, value: staleCatalog } }));
    expect(await activeCaller).toEqual(staleCatalog);

    // Next caller must not receive the stale response from cache.
    const nextCaller = loadSideChatModelCatalog();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const freshCatalog = { groups: [{ id: "fresh", name: "Fresh", models: [] }] };
    freshPending.resolve(jsonResponse({ result: { ok: true, value: freshCatalog } }));
    expect(await nextCaller).toEqual(freshCatalog);

    // Fresh response is now cached.
    expect(await loadSideChatModelCatalog()).toEqual(freshCatalog);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("clearGroupModelCatalogCache clears refresh flights for hostId and blocks stale cache writeback", async () => {
    const staleRead = Promise.withResolvers<Response>();
    const staleRefresh = Promise.withResolvers<Response>();
    const freshRead = Promise.withResolvers<Response>();
    let fetchCalls = 0;
    const fetchMock = vi.fn(() => {
      fetchCalls += 1;
      if (fetchCalls === 1) return staleRead.promise;
      if (fetchCalls === 2) return staleRefresh.promise;
      return freshRead.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const oldRead = groupsApi.loadModelCatalog("peer:alpha");
    const oldRefresh = groupsApi.loadModelCatalog("peer:alpha", { refresh: true });
    expect(fetchCalls).toBe(2);

    clearGroupModelCatalogCache("peer:alpha");

    // Stale read and refresh flights must not populate cache after invalidation.
    const staleCatalog = {
      groups: [{ id: "stale", name: "Stale", models: [] }],
      routableProviders: [],
      failures: [],
      notInstalled: [],
    };
    staleRead.resolve(jsonResponse({ result: { ok: true, value: staleCatalog } }));
    staleRefresh.resolve(jsonResponse({ result: { ok: true, value: staleCatalog } }));
    expect(await oldRead).toEqual(staleCatalog);
    expect(await oldRefresh).toEqual(staleCatalog);

    // New refresh call must not piggyback on the invalidated refresh flight.
    const newRead = groupsApi.loadModelCatalog("peer:alpha", { refresh: true });
    expect(fetchCalls).toBe(3);
    const freshCatalog = {
      groups: [{ id: "fresh", name: "Fresh", models: [] }],
      routableProviders: [],
      failures: [],
      notInstalled: [],
    };
    freshRead.resolve(jsonResponse({ result: { ok: true, value: freshCatalog } }));
    expect(await newRead).toEqual(freshCatalog);

    // Fresh catalog is cached for subsequent normal reads.
    expect(await groupsApi.loadModelCatalog("peer:alpha")).toEqual(freshCatalog);
    expect(fetchCalls).toBe(3);
  });
});
