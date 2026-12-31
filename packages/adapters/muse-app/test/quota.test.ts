import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";
import { hostTurnIdSchema } from "@codexhost/shared-contracts";

import {
  MUSE_APP_HARNESS_ID,
  MUSE_COOKIE_METHOD_ID,
  MuseAppAdapter,
  MuseQuotaController,
  MuseRiskGuard,
  clearMuseActionIdCache,
  decodeReactFlight,
  extractMuseActionCandidatesFromChunk,
  extractMuseChunkUrlsFromHtml,
  extractMuseDeploymentIdFromHtml,
  extractMuseSubscriptionFromFlight,
  mapMuseSubscriptionToAccountSnapshot,
  type MuseFetch,
} from "../src/index.js";
import { MockMuseServer } from "./mock-muse-server.js";

const ACTION_ID_OLD = "40aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const ACTION_ID_NEW = "40bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeFlightResponse(subscription: Record<string, unknown>): string {
  return ['0:{"a":"$@1","f":"","b":"build-1"}', `1:${JSON.stringify({ subscription })}`].join("\n");
}

function collectOutputs(session: HarnessSession): {
  items: HarnessOutput[];
  waitFor: (
    predicate: (output: HarnessOutput) => boolean,
    timeoutMs?: number,
  ) => Promise<HarnessOutput>;
  done: Promise<void>;
} {
  const items: HarnessOutput[] = [];
  const waiters: Array<{
    predicate: (output: HarnessOutput) => boolean;
    resolve: (output: HarnessOutput) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  const done = (async () => {
    for await (const output of session.outputs) {
      items.push(output);
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const waiter = waiters[i]!;
        if (waiter.predicate(output)) {
          clearTimeout(waiter.timer);
          waiters.splice(i, 1);
          waiter.resolve(output);
        }
      }
    }
    for (const waiter of waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("Session outputs ended before expected event"));
    }
  })();

  const waitFor = (predicate: (output: HarnessOutput) => boolean, timeoutMs = 5_000) => {
    const existing = items.find(predicate);
    if (existing) return Promise.resolve(existing);
    return new Promise<HarnessOutput>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Timed out waiting for session output")),
        timeoutMs,
      );
      waiters.push({ predicate, resolve, reject, timer });
    });
  };

  return { items, waitFor, done };
}

describe("Meta Muse React Flight decoding & lossless quota mapping", () => {
  it("decodes Flight rows with $n BigInt, $D Date, $@ and $<hex> references, and HTML __next_f chunks", () => {
    const flight = [
      '0:{"subscription":"$@2"}',
      '1:{"tierId":"t-pro","name":"Muse Pro","tierCode":"HATCH_PRO","isPaid":true,"rank":2}',
      '2:{"tier":"$1","usage":"$a","statusSubtitle":"Resets weekly","usageRowLabel":"Plan usage","topupBalance":"$n75000","topupTotal":"$n100000"}',
      'a:{"state":"METERED","percentUsed":42.5,"resetsAt":"$D2026-12-31T23:59:59.000Z","quotaStatus":"OK"}',
    ].join("\n");

    const decoded = decodeReactFlight(flight);
    expect(decoded.get("0")).toBeTruthy();

    const sub = extractMuseSubscriptionFromFlight(flight);
    expect(sub).toEqual({
      tier: { tierId: "t-pro", name: "Muse Pro", tierCode: "HATCH_PRO", isPaid: true, rank: 2 },
      usage: {
        state: "METERED",
        percentUsed: 42.5,
        resetsAt: "2026-12-31T23:59:59.000Z",
        quotaStatus: "OK",
      },
      statusSubtitle: "Resets weekly",
      usageRowLabel: "Plan usage",
      topupBalance: 75000,
      topupTotal: 100000,
    });

    // HTML self.__next_f.push extraction
    const html = `<html><head data-dpl-id="dpl_xyz"></head><body><script>self.__next_f.push([1,"1:{\\"subscription\\":{\\"tier\\":{\\"tierCode\\":\\"HATCH_FREE\\"},\\"usage\\":{\\"state\\":\\"METERED\\",\\"percentUsed\\":15,\\"resetsAt\\":\\"$n1798761599\\"}}}\\n"])</script></body></html>`;
    const fromHtml = extractMuseSubscriptionFromFlight(html);
    expect(fromHtml?.tier?.tierCode).toBe("HATCH_FREE");
    expect(fromHtml?.usage?.percentUsed).toBe(15);
    expect(fromHtml?.usage?.resetsAt).toBe(1798761599);
    expect(extractMuseDeploymentIdFromHtml(html)).toBe("dpl_xyz");
  });

  it("maps METERED + topup with dimensionless percentage only (no raw used/limit/unit) and strict periodType", () => {
    const snapshot = mapMuseSubscriptionToAccountSnapshot(
      {
        tier: { tierCode: "HATCH_PRO", isPaid: true },
        usage: {
          state: "METERED",
          percentUsed: 63.24,
          resetsAt: 1798761599, // Unix seconds -> ISO UTC
        },
        statusSubtitle: "每周一重置",
        topupBalance: 2500,
        topupTotal: 10000,
      },
      { email: "alpha@muse.test", label: "Work Muse" },
    );

    expect(snapshot).toEqual({
      email: "alpha@muse.test",
      label: "Work Muse",
      plan: "Pro",
      credits: {
        periodType: "weekly",
        usedPercent: 63.2,
        resetsAt: new Date(1798761599 * 1000).toISOString(),
        localizations: {
          en: { label: "Plan usage" },
          "zh-CN": { label: "套餐额度" },
        },
        productUsage: [
          {
            product: "additional-tokens",
            periodType: "unknown",
            usagePercent: 75,
            localizations: {
              en: { label: "Additional tokens" },
              "zh-CN": { label: "额外用量" },
            },
          },
        ],
      },
    });
    expect(snapshot?.balance).toBeUndefined();
    const topup = snapshot?.credits?.productUsage?.[0];
    expect(topup?.used).toBeUndefined();
    expect(topup?.limit).toBeUndefined();
    expect(topup?.unit).toBeUndefined();

    // Subtitle without explicit daily/weekly/monthly maps strictly to "unknown"
    const unknownPeriod = mapMuseSubscriptionToAccountSnapshot({
      tier: { tierCode: "HATCH_FREE" },
      usage: { state: "METERED", percentUsed: 120, resetsAt: 1798761599000 },
      statusSubtitle: "Resets soon",
    });
    expect(unknownPeriod?.plan).toBe("Free");
    expect(unknownPeriod?.credits?.periodType).toBe("unknown");
    expect(unknownPeriod?.credits?.usedPercent).toBe(100);
    expect(unknownPeriod?.credits?.resetsAt).toBe(new Date(1798761599000).toISOString());

    const monthly = mapMuseSubscriptionToAccountSnapshot({
      usage: { state: "METERED", percentUsed: 10 },
      statusSubtitle: "Billed monthly",
    });
    expect(monthly?.credits?.periodType).toBe("monthly");

    const daily = mapMuseSubscriptionToAccountSnapshot({
      usage: { state: "METERED", percentUsed: 5 },
      statusSubtitle: "每日刷新",
    });
    expect(daily?.credits?.periodType).toBe("daily");
  });

  it("maps UNLIMITED without usedPercent and returns null for UNKNOWN without valid topup", () => {
    const unlimited = mapMuseSubscriptionToAccountSnapshot({
      tier: { name: "Muse Unlimited" },
      usage: { state: "UNLIMITED" },
    });
    expect(unlimited).toEqual({
      plan: "Muse Unlimited",
      credits: {
        periodType: "unknown",
        creditBalance: { unlimited: true },
        localizations: {
          en: { label: "Plan usage" },
          "zh-CN": { label: "套餐额度" },
        },
      },
    });
    expect(unlimited?.credits?.usedPercent).toBeUndefined();

    const unknownEmpty = mapMuseSubscriptionToAccountSnapshot({
      tier: { name: "Muse Free" },
      usage: { state: "UNKNOWN" },
      topupTotal: 0,
      topupBalance: 0,
    });
    expect(unknownEmpty).toBeNull();
  });

  it("extracts prioritized same-origin chunk URLs and fetchSubscriptionAction IDs from minified JS", () => {
    const html = `
      <script src="/_next/static/chunks/vendor-1.js"></script>
      <script src="/_next/static/chunks/app/layout-2.js"></script>
      <script src="/_next/static/chunks/app/settings/usage-3.js?dpl=dpl_1"></script>
      <script src="https://evil.example/_next/static/chunks/settings-9.js"></script>
    `;
    const urls = extractMuseChunkUrlsFromHtml(html, "https://muse.ai");
    expect(urls).toEqual([
      "https://muse.ai/_next/static/chunks/app/settings/usage-3.js?dpl=dpl_1",
      "https://muse.ai/_next/static/chunks/app/layout-2.js",
      "https://muse.ai/_next/static/chunks/vendor-1.js",
    ]);

    const chunk = `
      e.other=(0,r.createServerReference)("${ACTION_ID_OLD}",r.callServer,void 0,r.findSourceMapURL,"otherAction"),
      e.sub=(0,r.createServerReference)("${ACTION_ID_NEW}",r.callServer,void 0,r.findSourceMapURL,"fetchSubscriptionAction");
    `;
    expect(extractMuseActionCandidatesFromChunk(chunk)).toEqual([ACTION_ID_NEW]);
  });
});

describe("MuseQuotaController dynamic discovery, fallback & risk isolation", () => {
  beforeEach(() => {
    clearMuseActionIdCache();
  });

  it("reuses cached Action ID on hit, rediscovers anonymously on 404 without cookies on chunks, and preserves riskGuard", async () => {
    const requests: Array<{
      method: string;
      url: string;
      headers: Record<string, string>;
    }> = [];

    const mockFetch: MuseFetch = async (url, init) => {
      const headers = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      );
      const method = init?.method ?? "GET";
      requests.push({ method, url, headers });

      if (method === "POST" && url === "https://muse.ai/") {
        if (headers["next-action"] === ACTION_ID_OLD) {
          return new Response("Not Found", {
            status: 404,
            headers: { "x-nextjs-action-not-found": "1" },
          });
        }
        if (headers["next-action"] === ACTION_ID_NEW) {
          return new Response(
            makeFlightResponse({
              tier: { name: "Muse Plus", tierCode: "HATCH_PLUS" },
              usage: { state: "METERED", percentUsed: 37, resetsAt: "2026-12-31T00:00:00.000Z" },
              statusSubtitle: "Resets weekly",
            }),
            { status: 200, headers: { "Content-Type": "text/x-component" } },
          );
        }
      }

      if (method === "GET" && url === "https://muse.ai/") {
        return new Response(
          `<html data-dpl-id="dpl_2026"><head><script src="/_next/static/chunks/settings-abc.js"></script></head></html>`,
          { status: 200, headers: { "Content-Type": "text/html" } },
        );
      }

      if (method === "GET" && url === "https://muse.ai/_next/static/chunks/settings-abc.js") {
        return new Response(
          `exports.fetchSubscription=(0,a.createServerReference)("${ACTION_ID_NEW}",a.callServer,void 0,a.findSourceMapURL,"fetchSubscriptionAction")`,
          { status: 200, headers: { "Content-Type": "application/javascript" } },
        );
      }

      return new Response("unexpected", { status: 500 });
    };

    const riskGuard = new MuseRiskGuard();
    const controller = new MuseQuotaController({
      origin: "https://muse.ai",
      fetch: mockFetch,
      riskGuard,
      initialActionId: ACTION_ID_OLD,
      cooldownMs: 300_000,
      getActiveSlotSummary: async () => ({
        slotId: "slot-1",
        email: "alpha@muse.test",
        label: "Alpha",
        cookieHeader: "hatch_sess=secret-cookie",
      }),
    });

    const first = await controller.inspectAccount();
    expect(first?.plan).toBe("Muse Plus");
    expect(first?.credits?.usedPercent).toBe(37);
    expect(first?.credits?.periodType).toBe("weekly");

    // Verify chunk fetch was strictly anonymous (no Cookie header).
    const chunkReq = requests.find((r) => r.url.includes("/_next/static/chunks/settings-abc.js"));
    expect(chunkReq).toBeDefined();
    expect(chunkReq?.headers.cookie).toBeUndefined();

    // Verify successful Action POST carried deployment ID and browser Fetch Metadata headers.
    const successPost = requests.find(
      (r) => r.method === "POST" && r.headers["next-action"] === ACTION_ID_NEW,
    );
    expect(successPost?.headers["x-deployment-id"]).toBe("dpl_2026");
    expect(successPost?.headers["sec-fetch-site"]).toBe("same-origin");
    expect(successPost?.headers["sec-fetch-mode"]).toBe("cors");
    expect(successPost?.headers.accept).toBe("text/x-component");

    // Action 404 during rediscovery MUST NOT touch riskGuard.
    expect(riskGuard.consecutiveAuthFailures).toBe(0);
    expect(riskGuard.riskState).toBeNull();

    // A second controller for the same origin reuses the process-wide Action ID cache in 1 POST.
    const countBefore = requests.length;
    const secondController = new MuseQuotaController({
      origin: "https://muse.ai",
      fetch: mockFetch,
      riskGuard,
      getActiveSlotSummary: async () => ({
        slotId: "slot-1",
        email: "alpha@muse.test",
        label: "Alpha",
        cookieHeader: "hatch_sess=secret-cookie",
      }),
    });
    const second = await secondController.inspectAccount({ refresh: true });
    expect(second?.credits?.usedPercent).toBe(37);
    expect(requests.length - countBefore).toBe(1);
    expect(requests.at(-1)?.method).toBe("POST");
    expect(requests.at(-1)?.headers["next-action"]).toBe(ACTION_ID_NEW);

    controller.close();
    secondController.close();
  });

  it("falls back to GET /settings RSC when Server Actions fail", async () => {
    const rscHeaders: Record<string, string>[] = [];
    const mockFetch: MuseFetch = async (url, init) => {
      const headers = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      );
      if (init?.method === "POST") {
        return new Response("Forbidden", { status: 403 });
      }
      if (url === "https://muse.ai/settings" && headers.rsc === "1") {
        rscHeaders.push(headers);
        return new Response(
          makeFlightResponse({
            tier: { name: "Muse Free", tierCode: "HATCH_FREE" },
            usage: { state: "METERED", percentUsed: 81 },
            statusSubtitle: "Resets monthly",
          }),
          { status: 200, headers: { "Content-Type": "text/x-component" } },
        );
      }
      return new Response("<html><body>no chunks</body></html>", { status: 200 });
    };

    const riskGuard = new MuseRiskGuard();
    const controller = new MuseQuotaController({
      origin: "https://muse.ai",
      fetch: mockFetch,
      riskGuard,
      initialActionId: ACTION_ID_OLD,
      getActiveSlotSummary: async () => ({
        slotId: "slot-1",
        email: "alpha@muse.test",
        cookieHeader: "hatch_sess=secret",
      }),
    });

    const result = await controller.inspectAccount();
    expect(result?.credits?.usedPercent).toBe(81);
    expect(result?.credits?.periodType).toBe("monthly");
    expect(rscHeaders).toHaveLength(1);
    expect(rscHeaders[0]?.["next-url"]).toBe("/settings");
    expect(rscHeaders[0]?.accept).toBe("text/x-component");
    // Even with Action 403, riskGuard must remain untouched.
    expect(riskGuard.consecutiveAuthFailures).toBe(0);
    expect(riskGuard.riskState).toBeNull();
    controller.close();
  });

  it("short-circuits when riskGuard is tripped, clears cache on 401/logged-out, and enforces backoff", async () => {
    let fetchCalls = 0;
    let mode: "ok" | "429" | "401" = "ok";
    let nowMs = 1_700_000_000_000;

    const mockFetch: MuseFetch = async () => {
      fetchCalls += 1;
      if (mode === "429") return new Response("rate limited", { status: 429 });
      if (mode === "401") return new Response("unauthorized", { status: 401 });
      return new Response(
        makeFlightResponse({
          tier: { name: "Muse Pro" },
          usage: { state: "METERED", percentUsed: 22 },
        }),
        { status: 200 },
      );
    };

    const riskGuard = new MuseRiskGuard();
    const controller = new MuseQuotaController({
      origin: "https://muse.ai",
      fetch: mockFetch,
      riskGuard,
      initialActionId: ACTION_ID_NEW,
      cooldownMs: 300_000,
      backoffMs: [60_000, 300_000, 900_000],
      now: () => new Date(nowMs),
      getActiveSlotSummary: async () => ({
        slotId: "slot-1",
        cookieHeader: "hatch_sess=abc",
      }),
    });

    // Tripped riskGuard immediately short-circuits with 0 requests.
    riskGuard.trip("checkpoint", "manual verification");
    expect(await controller.inspectAccount({ refresh: true })).toBeNull();
    expect(controller.credits()).toBeNull();
    expect(fetchCalls).toBe(0);

    // Reset riskGuard -> normal fetch populates cache.
    riskGuard.reset();
    const ok = await controller.inspectAccount();
    expect(ok?.credits?.usedPercent).toBe(22);
    expect(fetchCalls).toBe(1);

    // Within cooldown -> refreshCredits() does not make network calls.
    nowMs += 30_000;
    expect((await controller.refreshCredits())?.usedPercent).toBe(22);
    expect(fetchCalls).toBe(1);

    // After cooldown expires, 429 triggers exponential backoff (60s) and preserves last known credits.
    nowMs += 300_000;
    mode = "429";
    expect((await controller.refreshCredits())?.usedPercent).toBe(22);
    expect(fetchCalls).toBe(2);
    nowMs += 30_000;
    expect((await controller.refreshCredits())?.usedPercent).toBe(22);
    expect(fetchCalls).toBe(2); // still backed off

    // Explicit refresh bypasses backoff; 401 clears memory cache without tripping riskGuard.
    mode = "401";
    expect(await controller.inspectAccount({ refresh: true })).toBeNull();
    expect(controller.credits()).toBeNull();
    expect(riskGuard.consecutiveAuthFailures).toBe(0);
    expect(riskGuard.riskState).toBeNull();

    controller.close();
  });

  it("continues the current query once after passive discovery invalidates the generation", async () => {
    let activeSlot: { slotId: string; cookieHeader: string } | null = null;
    let fetchCalls = 0;
    let discoverCalls = 0;

    const mockFetch: MuseFetch = async () => {
      fetchCalls += 1;
      return new Response(
        makeFlightResponse({
          tier: { name: "Muse Pro" },
          usage: { state: "METERED", percentUsed: 48 },
        }),
        { status: 200 },
      );
    };

    const controller = new MuseQuotaController({
      origin: "https://muse.ai",
      fetch: mockFetch,
      riskGuard: new MuseRiskGuard(),
      initialActionId: ACTION_ID_NEW,
      getActiveSlotSummary: async () => activeSlot,
      tryDiscoverPassiveCredential: async () => {
        discoverCalls += 1;
        activeSlot = { slotId: "slot-discovered", cookieHeader: "hatch_sess=discovered" };
        controller.invalidate();
        return { cookieHeader: "hatch_sess=discovered" };
      },
    });

    const snapshot = await controller.inspectAccount();
    expect(snapshot?.plan).toBe("Muse Pro");
    expect(snapshot?.credits?.usedPercent).toBe(48);
    expect(discoverCalls).toBe(1);
    expect(fetchCalls).toBe(1);
    controller.close();

    // Retry happens at most once if the slot is still absent after discovery invalidates.
    let emptyDiscoverCalls = 0;
    let emptyFetchCalls = 0;
    const emptyController = new MuseQuotaController({
      origin: "https://muse.ai",
      fetch: async () => {
        emptyFetchCalls += 1;
        return new Response("unexpected", { status: 500 });
      },
      riskGuard: new MuseRiskGuard(),
      initialActionId: ACTION_ID_NEW,
      getActiveSlotSummary: async () => null,
      tryDiscoverPassiveCredential: async () => {
        emptyDiscoverCalls += 1;
        emptyController.invalidate();
        return { cookieHeader: "hatch_sess=gone" };
      },
    });
    expect(await emptyController.inspectAccount()).toBeNull();
    expect(emptyDiscoverCalls).toBe(1);
    expect(emptyFetchCalls).toBe(0);
    emptyController.close();
  });

  it("preserves cooldown/backoff across #clearMemoryCacheIfPresent() for 401 and null-mapped responses", async () => {
    let nowMs = 1_700_000_000_000;
    let fetchCalls = 0;
    let mode: "401" | "unknown" | "ok" = "401";

    const mockFetch: MuseFetch = async () => {
      fetchCalls += 1;
      if (mode === "401") return new Response("unauthorized", { status: 401 });
      if (mode === "unknown") {
        return new Response(
          makeFlightResponse({
            tier: { name: "Muse Free" },
            usage: { state: "UNKNOWN" },
          }),
          { status: 200 },
        );
      }
      return new Response(
        makeFlightResponse({
          tier: { name: "Muse Pro" },
          usage: { state: "METERED", percentUsed: 12 },
        }),
        { status: 200 },
      );
    };

    const controller = new MuseQuotaController({
      origin: "https://muse.ai",
      fetch: mockFetch,
      riskGuard: new MuseRiskGuard(),
      initialActionId: ACTION_ID_NEW,
      cooldownMs: 300_000,
      backoffMs: [60_000, 300_000],
      now: () => new Date(nowMs),
      getActiveSlotSummary: async () => ({
        slotId: "slot-1",
        cookieHeader: "hatch_sess=abc",
      }),
    });

    // 401 enters backoff and prevents immediate re-probing.
    expect(await controller.inspectAccount()).toBeNull();
    expect(fetchCalls).toBe(1);
    nowMs += 30_000;
    expect(await controller.inspectAccount()).toBeNull();
    expect(await controller.refreshCredits()).toBeNull();
    expect(fetchCalls).toBe(1);

    // After backoff expires, a valid response that maps to null cools down for cooldownMs.
    nowMs += 35_000;
    mode = "unknown";
    expect(await controller.inspectAccount()).toBeNull();
    expect(fetchCalls).toBe(2);
    nowMs += 120_000;
    expect(await controller.inspectAccount()).toBeNull();
    expect(await controller.refreshCredits()).toBeNull();
    expect(fetchCalls).toBe(2);

    // After cooldownMs elapses, passive inspection probes again.
    nowMs += 200_000;
    mode = "ok";
    const recovered = await controller.inspectAccount();
    expect(recovered?.credits?.usedPercent).toBe(12);
    expect(fetchCalls).toBe(3);

    controller.close();
  });
});

describe("MuseAppAdapter quota integration: slots, cacheVersion, turns & discovery guard", () => {
  const tempDirs: string[] = [];
  const servers: MockMuseServer[] = [];
  const adapters: MuseAppAdapter[] = [];

  beforeEach(() => {
    clearMuseActionIdCache();
  });

  afterEach(async () => {
    for (const adapter of adapters.splice(0)) await adapter.close();
    for (const server of servers.splice(0)) await server.close();
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("integrates inspectAccount, credits(), refreshCredits(), slot cachedCredits persistence, slot switch invalidation, and turn.completed credit notifications", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-muse-quota-"));
    tempDirs.push(dir);

    const server = new MockMuseServer({
      accounts: [
        {
          cookieToken: "sess-alpha",
          viewerId: "viewer-alpha",
          email: "alpha@muse.test",
          name: "Alpha",
        },
        {
          cookieToken: "sess-beta",
          viewerId: "viewer-beta",
          email: "beta@muse.test",
          name: "Beta",
        },
      ],
      onGatewayRequest: (ctx) => {
        if (ctx.pathname === "/chat/subscribe") {
          ctx.startNdjson({ ok: true, seq: 1 });
          return;
        }
        if (ctx.pathname === "/chat/stream") {
          const body = JSON.parse(new TextDecoder().decode(ctx.body)) as { session_id?: string };
          const sessionId = body.session_id ?? "sess-1";
          const stream = ctx.startNdjson({
            ok: true,
            session_id: sessionId,
            user_message_id: "u-1",
          });
          setTimeout(() => {
            stream.sendNdjson(
              {
                seq: 2,
                event: "delta.message_done",
                data: {
                  session_id: sessionId,
                  message_id: "m-1",
                  text: "Hello from Muse",
                  status: "completed",
                },
              },
              true,
            );
          }, 15);
          return;
        }
        if (ctx.pathname === "/chat/history") {
          ctx.sendJson(200, { ok: true, result: { chat_events: [] } });
          return;
        }
        ctx.sendJson(200, { ok: true });
      },
    });
    await server.start();
    servers.push(server);

    let alphaPercent = 40;
    const betaPercent = 85;
    let nowMs = 1_750_000_000_000;

    // Intercept quota requests to the mock origin while forwarding control-plane /api/* to MockMuseServer.
    const hybridFetch: MuseFetch = async (url, init) => {
      const parsed = new URL(url);
      if (parsed.pathname.startsWith("/api/")) {
        return globalThis.fetch(url, init);
      }
      const headers = Object.fromEntries(
        Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [
          k.toLowerCase(),
          v,
        ]),
      );
      if (init?.method === "POST" && parsed.pathname === "/") {
        const cookie = headers.cookie ?? "";
        const isBeta = cookie.includes("sess-beta");
        return new Response(
          makeFlightResponse({
            tier: {
              name: isBeta ? "Muse Pro" : "Muse Free",
              tierCode: isBeta ? "HATCH_PRO" : "HATCH_FREE",
            },
            usage: {
              state: "METERED",
              percentUsed: isBeta ? betaPercent : alphaPercent,
              resetsAt: "2026-12-31T00:00:00.000Z",
            },
            statusSubtitle: "Resets weekly",
          }),
          { status: 200, headers: { "Content-Type": "text/x-component" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const adapter = new MuseAppAdapter({
      authSlotsDir: path.join(dir, "auth-slots"),
      baseUrl: server.baseUrl,
      noiseUrl: server.noiseUrl,
      fetch: hybridFetch,
      browserExecutable: null,
      localBrowserDiscovery: false,
      settleDelayMs: 15,
      now: () => new Date(nowMs),
      gatewayOptions: { heartbeatIntervalMs: 0, idleTimeoutMs: 0, autoReconnect: false },
      quotaOptions: { initialActionId: ACTION_ID_NEW, cooldownMs: 10_000 },
    });
    adapters.push(adapter);

    // Sign in Alpha and Beta slots.
    const alphaAuth = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sess-alpha; hatch_gw=gw-a" },
    });
    const alphaSlotId = alphaAuth.activeAccountId!;

    // credits() is synchronous with zero I/O before first refresh.
    expect(adapter.credits()).toBeNull();

    // inspectAccount fetches Alpha's quota, updates credits(), and persists cachedCredits onto slot metadata.
    const alphaSnapshot = await adapter.inspectAccount();
    expect(alphaSnapshot?.email).toBe("alpha@muse.test");
    expect(alphaSnapshot?.plan).toBe("Muse Free");
    expect(alphaSnapshot?.credits?.usedPercent).toBe(40);
    expect(adapter.credits()?.usedPercent).toBe(40);

    // Quota probe MUST NOT wake the VM or open Noise WSS.
    expect(server.controlPlaneCalls.some((c) => c.path.includes("wake"))).toBe(false);
    expect(server.gatewayCalls).toHaveLength(0);

    const statusAfterAlpha = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "status",
    });
    const alphaAccount = statusAfterAlpha.accounts.find((a) => a.id === alphaSlotId);
    expect(alphaAccount?.plan).toBe("Muse Free");
    expect(alphaAccount?.cachedCredits?.usedPercent).toBe(40);
    expect(alphaAccount?.cachedQuotaUpdatedAt).toBe(new Date(nowMs).toISOString());

    // Open a session, advance past cooldown, bump Alpha's server usage, run a Turn ->
    // turn.completed triggers passive refreshCredits() and emits session.accountCredits.changed.
    const opened = await adapter.open({ kind: "create", cwd: "/tmp" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const collector = collectOutputs(opened.value);

    alphaPercent = 55;
    nowMs += 20_000;
    const turnId = hostTurnIdSchema.parse("turn-quota-1");
    const started = await opened.value.execute({
      type: "turn.start",
      turnId,
      input: [{ type: "text", text: "hi" }],
    });
    expect(started.ok).toBe(true);

    await collector.waitFor(
      (output) => output.kind === "event" && output.event.type === "turn.completed",
    );
    await collector.waitFor(
      (output) => output.kind === "event" && output.event.type === "session.accountCredits.changed",
    );
    expect(adapter.credits()?.usedPercent).toBe(55);

    // Add Beta slot -> invalidates memory cache & bumps accountCacheVersion().
    const versionBeforeBeta = adapter.accountCacheVersion();
    await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      addAsNewSlot: true,
      secrets: { cookies: "hatch_sess=sess-beta; hatch_gw=gw-b" },
    });
    expect(adapter.accountCacheVersion()).not.toBe(versionBeforeBeta);
    expect(adapter.credits()).toBeNull();

    const betaSnapshot = await adapter.inspectAccount();
    expect(betaSnapshot?.email).toBe("beta@muse.test");
    expect(betaSnapshot?.plan).toBe("Muse Pro");
    expect(betaSnapshot?.credits?.usedPercent).toBe(85);

    // Both slots retain their own cachedCredits in auth status.
    const bothStatus = await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "status",
    });
    expect(
      bothStatus.accounts.find((a) => a.email === "alpha@muse.test")?.cachedCredits?.usedPercent,
    ).toBe(55);
    expect(
      bothStatus.accounts.find((a) => a.email === "beta@muse.test")?.cachedCredits?.usedPercent,
    ).toBe(85);

    // Switch back to Alpha -> invalidates memory cache & bumps cacheVersion again.
    const versionBeforeSwitch = adapter.accountCacheVersion();
    await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "switchAccount",
      accountId: alphaSlotId,
    });
    expect(adapter.accountCacheVersion()).not.toBe(versionBeforeSwitch);
    expect(adapter.credits()).toBeNull();
  });

  it("never triggers local browser discovery when allowCredentialRefresh is false", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-muse-quota-nocred-"));
    tempDirs.push(dir);

    const adapter = new MuseAppAdapter({
      authSlotsDir: path.join(dir, "auth-slots"),
      browserExecutable: null,
      localBrowserDiscovery: {},
    });
    adapters.push(adapter);

    const discoverySpy = vi.spyOn(adapter.auth, "tryDiscoverLocalBrowserCredential");
    expect(await adapter.inspectAccount({ allowCredentialRefresh: false })).toBeNull();
    expect(await adapter.refreshCredits()).toBeNull();
    expect(discoverySpy).not.toHaveBeenCalled();
  });

  it("swallows background refreshCredits rejections when getActiveSlotSummary fails after turn completion", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-muse-quota-bgerr-"));
    tempDirs.push(dir);

    const server = new MockMuseServer({
      accounts: [
        {
          cookieToken: "sess-bg",
          viewerId: "viewer-bg",
          email: "bg@muse.test",
          name: "Bg",
        },
      ],
      onGatewayRequest: (ctx) => {
        if (ctx.pathname === "/chat/subscribe") {
          ctx.startNdjson({ ok: true, seq: 1 });
          return;
        }
        if (ctx.pathname === "/chat/stream") {
          const body = JSON.parse(new TextDecoder().decode(ctx.body)) as { session_id?: string };
          const sessionId = body.session_id ?? "sess-bg";
          const stream = ctx.startNdjson({
            ok: true,
            session_id: sessionId,
            user_message_id: "u-bg",
          });
          setTimeout(() => {
            stream.sendNdjson(
              {
                seq: 2,
                event: "delta.message_done",
                data: {
                  session_id: sessionId,
                  message_id: "m-bg",
                  text: "done",
                  status: "completed",
                },
              },
              true,
            );
          }, 15);
          return;
        }
        if (ctx.pathname === "/chat/history") {
          ctx.sendJson(200, { ok: true, result: { chat_events: [] } });
          return;
        }
        ctx.sendJson(200, { ok: true });
      },
    });
    await server.start();
    servers.push(server);

    const adapter = new MuseAppAdapter({
      authSlotsDir: path.join(dir, "auth-slots"),
      baseUrl: server.baseUrl,
      noiseUrl: server.noiseUrl,
      browserExecutable: null,
      localBrowserDiscovery: false,
      settleDelayMs: 15,
      gatewayOptions: { heartbeatIntervalMs: 0, idleTimeoutMs: 0, autoReconnect: false },
    });
    adapters.push(adapter);

    await adapter.auth.handle({
      harnessId: MUSE_APP_HARNESS_ID,
      action: "loginStart",
      methodId: MUSE_COOKIE_METHOD_ID,
      secrets: { cookies: "hatch_sess=sess-bg; hatch_gw=gw-bg" },
    });

    const opened = await adapter.open({ kind: "create", cwd: "/tmp" });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    const collector = collectOutputs(opened.value);

    const slotError = Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
    const summarySpy = vi.spyOn(adapter.auth, "getActiveSlotSummary").mockRejectedValue(slotError);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const started = await opened.value.execute({
        type: "turn.start",
        turnId: hostTurnIdSchema.parse("turn-bg-err-1"),
        input: [{ type: "text", text: "hi" }],
      });
      expect(started.ok).toBe(true);

      await collector.waitFor(
        (output) => output.kind === "event" && output.event.type === "turn.completed",
      );
      await new Promise((resolve) => setTimeout(resolve, 50));

      expect(summarySpy).toHaveBeenCalled();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
