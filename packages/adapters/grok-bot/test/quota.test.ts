// SPDX-License-Identifier: LGPL-3.0-only

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HarnessOutput, HarnessSession } from "@codexhost/harness-adapter";
import { hostTurnIdSchema, nativeSessionRefSchema } from "@codexhost/shared-contracts";

import {
  GROK_BOT_HARNESS_ID,
  GROK_BOT_SECRET_METHOD_ID,
  GrokBotAdapter,
  mapGrokBotUsageToAccountSnapshot,
} from "../src/index.js";
import { MockGrokConnectServer, makeFakeJwt } from "./mock-connect-server.js";

function collectOutputs(session: HarnessSession) {
  const received: HarnessOutput[] = [];
  const waiters: Array<() => void> = [];
  const pump = (async () => {
    for await (const output of session.outputs) {
      received.push(output);
      for (const wake of waiters.splice(0)) wake();
    }
    for (const wake of waiters.splice(0)) wake();
  })();

  const waitFor = async (
    predicate: (list: readonly HarnessOutput[]) => boolean,
    timeoutMs = 4_000,
  ) => {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(received)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for output. Got: ${JSON.stringify(received)}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    return received;
  };

  return { received, waitFor, done: pump };
}

describe("mapGrokBotUsageToAccountSnapshot", () => {
  const fixedNowMs = Date.parse("2026-06-01T00:00:00.000Z");

  it("maps standard weekly quota, prepaid balance, and GetMe fallback email without fabricating used/limit", () => {
    const snapshot = mapGrokBotUsageToAccountSnapshot({
      usageStatus: {
        usage_percent: "42.5",
        next_reset_timestamp_utc: "1780876800",
        grok_plan_label: "SuperGrok",
        prepaid_available_cents: "1250",
        prepaid_balance_unknown: false,
      },
      me: { email: "alice@example.com" },
      slot: { label: "Primary Account" },
      nowMs: fixedNowMs,
    });

    expect(snapshot).toEqual({
      email: "alice@example.com",
      label: "Primary Account",
      plan: "SuperGrok",
      credits: {
        usedPercent: 42.5,
        periodType: "weekly",
        resetsAt: new Date(1780876800 * 1000).toISOString(),
      },
      balance: {
        amount: 12.5,
        currency: "USD",
      },
    });
    expect(snapshot?.credits?.used).toBeUndefined();
    expect(snapshot?.credits?.limit).toBeUndefined();
  });

  it("maps unified account with additionalUsageLimit and sorted banked reset credits", () => {
    const snapshot = mapGrokBotUsageToAccountSnapshot({
      usageStatus: {
        isUnified: true,
        cursorPlanName: "Pro Plus",
        grokPlanLabel: "SuperGrok",
        usagePercent: 68,
        nextResetTimestampUtc: "2026-06-08T00:00:00.000Z",
        additionalUsageLimit: {
          state: "LIMITED",
          limitCents: 5000,
          spentCents: 1250,
          resetsAt: "2026-07-01T00:00:00.000Z",
        },
        availableBankedResetCount: 2,
        nextBankedResetRedeemAt: "2026-06-20T00:00:00.000Z",
      },
      bankedResets: {
        resets: [
          { expiresAt: "2026-06-25T00:00:00.000Z" },
          { expires_at: "2026-06-15T00:00:00.000Z" },
        ],
      },
      slot: { email: "unified@example.com", label: "Unified" },
      nowMs: fixedNowMs,
    });

    expect(snapshot).toEqual({
      email: "unified@example.com",
      label: "Unified",
      plan: "Pro Plus",
      credits: {
        usedPercent: 68,
        periodType: "weekly",
        resetsAt: "2026-06-08T00:00:00.000Z",
        productUsage: [
          {
            product: "additional-usage",
            periodType: "monthly",
            scope: {
              id: "additional-usage",
              label: "Additional Usage",
              localizations: {
                en: { label: "Additional Usage" },
                "zh-CN": { label: "额外用量上限" },
              },
            },
            localizations: {
              en: { label: "Additional Usage" },
              "zh-CN": { label: "额外用量上限" },
            },
            used: 12.5,
            limit: 50,
            unit: "USD",
            usagePercent: 25,
            resetsAt: "2026-07-01T00:00:00.000Z",
          },
        ],
        resetCredits: {
          availableCount: 2,
          nextExpiresAt: "2026-06-15T00:00:00.000Z",
          expiresAt: ["2026-06-15T00:00:00.000Z", "2026-06-25T00:00:00.000Z"],
        },
      },
    });
  });

  it("maps non-unified on-demand and team-pool windows from GetCurrentPeriodUsage and skips unlimited sentinel", () => {
    const withOnDemand = mapGrokBotUsageToAccountSnapshot({
      usageStatus: {
        isUnified: false,
        usagePercent: 15,
        freeTier: {},
        isTeamSeat: false,
      },
      currentPeriodUsage: {
        billingCycleEnd: "2026-07-01T00:00:00.000Z",
        spendLimitUsage: {
          individualUsed: 1500,
          individualLimit: 6000,
          pooledLimit: 100000,
          pooledUsed: 25000,
        },
      },
      nowMs: fixedNowMs,
    });

    expect(withOnDemand?.plan).toBe("Free");
    expect(withOnDemand?.credits?.productUsage).toEqual([
      {
        product: "on-demand",
        periodType: "monthly",
        scope: {
          id: "on-demand",
          label: "On-Demand",
          localizations: {
            en: { label: "On-Demand" },
            "zh-CN": { label: "按量限额" },
          },
        },
        localizations: {
          en: { label: "On-Demand" },
          "zh-CN": { label: "按量限额" },
        },
        used: 15,
        limit: 60,
        unit: "USD",
        usagePercent: 25,
        resetsAt: "2026-07-01T00:00:00.000Z",
      },
      {
        product: "team-pool",
        periodType: "monthly",
        scope: {
          id: "team-pool",
          label: "Team Pool",
          localizations: {
            en: { label: "Team Pool" },
            "zh-CN": { label: "团队共享池" },
          },
        },
        localizations: {
          en: { label: "Team Pool" },
          "zh-CN": { label: "团队共享池" },
        },
        used: 250,
        limit: 1000,
        unit: "USD",
        usagePercent: 25,
        resetsAt: "2026-07-01T00:00:00.000Z",
      },
    ]);

    const unlimitedSentinel = mapGrokBotUsageToAccountSnapshot({
      usageStatus: { isUnified: false, usagePercent: 10 },
      currentPeriodUsage: {
        spendLimitUsage: { individualUsed: 100, individualLimit: 1_000_000_000 },
      },
      nowMs: fixedNowMs,
    });
    expect(unlimitedSentinel?.credits?.productUsage).toBeUndefined();
  });

  it("maps trial credits account, enterprise pool account, and pure prepaid balance-only account", () => {
    const trial = mapGrokBotUsageToAccountSnapshot({
      usageStatus: {
        sandTrialExpiresAt: "2026-06-10T00:00:00.000Z",
        sandTrialCredits: {
          totalCents: 2000,
          remainingCents: 500,
          expiresAt: "2026-06-10T00:00:00.000Z",
        },
      },
      nowMs: fixedNowMs,
    });
    expect(trial).toEqual({
      plan: "Trial",
      credits: {
        used: 15,
        limit: 20,
        unit: "USD",
        label: "Trial Credits",
        localizations: {
          en: { label: "Trial Credits" },
          "zh-CN": { label: "试用额度" },
        },
        usedPercent: 75,
        resetsAt: "2026-06-10T00:00:00.000Z",
        periodType: "unknown",
      },
    });

    const enterprise = mapGrokBotUsageToAccountSnapshot({
      usageStatus: {
        usesPooledEnterpriseAllowance: true,
        isTeamSeat: true,
        grokPlanLabel: "Enterprise",
      },
      enterpriseSpendLimit: {
        limit_cents: "50000",
        spent_cents: "10000",
        period_end_ms: String(Date.parse("2026-07-01T00:00:00.000Z")),
      },
      nowMs: fixedNowMs,
    });
    expect(enterprise).toEqual({
      plan: "Enterprise",
      credits: {
        used: 100,
        limit: 500,
        unit: "USD",
        label: "Enterprise Pool",
        scope: {
          id: "enterprise-pool",
          label: "Enterprise Pool",
          localizations: {
            en: { label: "Enterprise Pool" },
            "zh-CN": { label: "企业共享池" },
          },
        },
        localizations: {
          en: { label: "Enterprise Pool" },
          "zh-CN": { label: "企业共享池" },
        },
        usedPercent: 20,
        resetsAt: "2026-07-01T00:00:00.000Z",
        periodType: "monthly",
      },
    });

    const purePrepaid = mapGrokBotUsageToAccountSnapshot({
      usageStatus: {
        includedLimitZero: true,
        hasNonZeroIncludedLimit: false,
        prepaidAvailableCents: 3500,
        prepaidBalanceUnknown: false,
      },
      nowMs: fixedNowMs,
    });
    expect(purePrepaid).toEqual({
      balance: {
        amount: 35,
        currency: "USD",
      },
    });
    expect(purePrepaid?.credits).toBeUndefined();

    const empty = mapGrokBotUsageToAccountSnapshot({
      usageStatus: {
        includedLimitZero: true,
        prepaidBalanceUnknown: true,
        prepaidAvailableCents: 3500,
      },
      nowMs: fixedNowMs,
    });
    expect(empty).toBeNull();
  });
});

describe("GrokBotAdapter quota integration, safety red lines, caching, and events", () => {
  let server: MockGrokConnectServer;
  let tempDir: string;
  let nowMs: number;
  let adapter: GrokBotAdapter;
  let keychainSpy: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    server = new MockGrokConnectServer();
    await server.start();
    tempDir = await mkdtemp(path.join(os.tmpdir(), "grok-bot-quota-"));
    nowMs = Date.parse("2026-06-01T00:00:00.000Z");
    keychainSpy = vi.fn(async () => "unexpected-keychain-read");

    adapter = new GrokBotAdapter({
      authSlotsDir: path.join(tempDir, "slots"),
      desktopAppDataDir: path.join(tempDir, "desktop-app"),
      readSafeStoragePassword: keychainSpy,
      apiBaseUrl: server.baseUrl,
      now: () => new Date(nowMs),
      quotaCooldownMs: 60_000,
      pollIntervalMs: 80,
      settleDelayMs: 60,
      watchReconnectBaseMs: 60,
      watchLifetimeLeadMs: 100,
    });

    server.onUnary = (method) => {
      if (method === "ListGrokBotAgents") {
        return { body: { agents: [{ agent_id: "bot-1", name: "Main Bot" }] } };
      }
      if (method === "ListGrokBotTranscriptEntries") {
        return { body: { entries: [], current_updated_seq: "1", generation: 1 } };
      }
      if (method === "SendGrokBotUserMessage") {
        return { body: { dispatched: true, delivery: 1 } };
      }
      return { body: {} };
    };
  });

  afterEach(async () => {
    await adapter.close();
    await server.stop();
    await rm(tempDir, { recursive: true, force: true });
  });

  async function signIn(options: {
    accessToken: string;
    refreshToken?: string;
    selectedTeamId?: string;
    xaiIssuer?: string;
    label?: string;
    addAsNewSlot?: boolean;
  }) {
    return adapter.auth.handle({
      harnessId: GROK_BOT_HARNESS_ID,
      action: "loginStart",
      methodId: GROK_BOT_SECRET_METHOD_ID,
      addAsNewSlot: options.addAsNewSlot,
      options: options.label ? { label: options.label } : undefined,
      secrets: {
        credential: JSON.stringify({
          accessToken: options.accessToken,
          ...(options.refreshToken ? { refreshToken: options.refreshToken } : {}),
          ...(options.selectedTeamId ? { selectedTeamId: options.selectedTeamId } : {}),
          ...(options.xaiIssuer ? { xaiIssuer: options.xaiIssuer } : {}),
        }),
      },
    });
  }

  it("never triggers Keychain discovery, Watch stream, or CreateGrokBotAgent when signed out", async () => {
    expect(adapter.accountCacheVersion()).toBeNull();
    expect(adapter.credits()).toBeNull();
    expect(adapter.balance()).toBeNull();

    expect(await adapter.inspectAccount()).toBeNull();
    expect(await adapter.refreshCredits()).toBeNull();
    expect(await adapter.refreshBalance()).toBeNull();

    expect(keychainSpy).not.toHaveBeenCalled();
    expect(server.watchStreams).toHaveLength(0);
    expect(server.requests).toHaveLength(0);
  });

  it("calls conditional DashboardService RPCs for unified resets and enterprise pool, and degrades silently on auxiliary errors", async () => {
    const calledPaths: string[] = [];
    let enterprisePayload: unknown = null;
    server.onHttp = (_req, url, rawBody) => {
      if (!url.pathname.startsWith("/aiserver.v1.DashboardService/")) return undefined;
      calledPaths.push(url.pathname);
      const rpc = url.pathname.slice("/aiserver.v1.DashboardService/".length);
      if (rpc === "GetSandUsageStatus") {
        return {
          body: {
            isUnified: true,
            cursorPlanName: "Ultra",
            usagePercent: 33,
            nextResetTimestampUtc: "2026-06-08T00:00:00.000Z",
            availableBankedResetCount: 2,
            nextBankedResetRedeemAt: "2026-06-18T00:00:00.000Z",
            prepaidAvailableCents: 1800,
            prepaidBalanceUnknown: false,
          },
        };
      }
      if (rpc === "GetCurrentPeriodUsage") {
        return { status: 500, body: { code: "internal", message: "boom" } };
      }
      if (rpc === "GetMe") {
        return { status: 503, body: { code: "unavailable" } };
      }
      if (rpc === "ListSandBankedResets") {
        return { status: 500, body: { code: "internal" } };
      }
      if (rpc === "GetSandEnterpriseSpendLimit") {
        enterprisePayload = JSON.parse(rawBody);
        return {
          body: {
            limitCents: 200000,
            spentCents: 50000,
            periodEndMs: Date.parse("2026-07-01T00:00:00.000Z"),
          },
        };
      }
      return undefined;
    };

    const jwtNoEmail = makeFakeJwt({
      sub: "user_no_email",
      exp: Math.floor(nowMs / 1000) + 3600,
    });
    await signIn({ accessToken: jwtNoEmail, refreshToken: "r1", label: "Unified Slot" });

    const snapshot = await adapter.inspectAccount();
    expect(snapshot).toEqual({
      label: "Unified Slot",
      plan: "Ultra",
      credits: {
        usedPercent: 33,
        periodType: "weekly",
        resetsAt: "2026-06-08T00:00:00.000Z",
        resetCredits: {
          availableCount: 2,
          nextExpiresAt: "2026-06-18T00:00:00.000Z",
        },
      },
      balance: { amount: 18, currency: "USD" },
    });
    expect(calledPaths).toContain("/aiserver.v1.DashboardService/GetSandUsageStatus");
    expect(calledPaths).toContain("/aiserver.v1.DashboardService/GetCurrentPeriodUsage");
    expect(calledPaths).toContain("/aiserver.v1.DashboardService/GetMe");
    expect(calledPaths).toContain("/aiserver.v1.DashboardService/ListSandBankedResets");
    expect(calledPaths).not.toContain("/aiserver.v1.DashboardService/GetSandEnterpriseSpendLimit");

    // Switch to enterprise team slot -> calls GetSandEnterpriseSpendLimit with numeric team_id
    calledPaths.length = 0;
    server.onHttp = (_req, url, rawBody) => {
      if (!url.pathname.startsWith("/aiserver.v1.DashboardService/")) return undefined;
      calledPaths.push(url.pathname);
      const rpc = url.pathname.slice("/aiserver.v1.DashboardService/".length);
      if (rpc === "GetSandUsageStatus") {
        return {
          body: {
            usesPooledEnterpriseAllowance: true,
            isTeamSeat: true,
            grokPlanLabel: "Enterprise",
          },
        };
      }
      if (rpc === "GetSandEnterpriseSpendLimit") {
        enterprisePayload = JSON.parse(rawBody);
        return {
          body: {
            limitCents: 200000,
            spentCents: 50000,
            periodEndMs: Date.parse("2026-07-01T00:00:00.000Z"),
          },
        };
      }
      return { body: {} };
    };

    const entJwt = makeFakeJwt({
      email: "ent@corp.example",
      exp: Math.floor(nowMs / 1000) + 3600,
    });
    await signIn({
      accessToken: entJwt,
      refreshToken: "r2",
      selectedTeamId: "4242",
      label: "Enterprise Slot",
      addAsNewSlot: true,
    });

    const entSnapshot = await adapter.inspectAccount();
    expect(enterprisePayload).toEqual({ team_id: 4242 });
    expect(calledPaths).not.toContain("/aiserver.v1.DashboardService/GetMe");
    expect(entSnapshot?.credits).toMatchObject({
      used: 500,
      limit: 2000,
      unit: "USD",
      usedPercent: 25,
      periodType: "monthly",
      localizations: {
        en: { label: "Enterprise Pool" },
        "zh-CN": { label: "企业共享池" },
      },
    });

    // Primary GetSandUsageStatus failure returns null
    server.onHttp = (_req, url) => {
      if (url.pathname === "/aiserver.v1.DashboardService/GetSandUsageStatus") {
        return { status: 503, body: { code: "unavailable" } };
      }
      return undefined;
    };
    expect(await adapter.inspectAccount({ refresh: true })).toBeNull();
  });

  it("enforces allowCredentialRefresh: false on expired token and HTTP 401 without ever refreshing", async () => {
    let oauthRefreshCalls = 0;
    let statusCalls = 0;
    let return401OnFirst = false;

    const freshJwt = makeFakeJwt({
      email: "user@example.com",
      exp: Math.floor(nowMs / 1000) + 7200,
    });
    const expiredJwt = makeFakeJwt({
      email: "user@example.com",
      exp: Math.floor(nowMs / 1000) - 60,
    });

    server.onHttp = (_req, url) => {
      if (url.pathname === "/oauth/token" || url.pathname.endsWith("/oauth2/token")) {
        oauthRefreshCalls += 1;
        return { body: { access_token: freshJwt, refresh_token: "r-new" } };
      }
      if (url.pathname === "/aiserver.v1.DashboardService/GetSandUsageStatus") {
        statusCalls += 1;
        if (return401OnFirst && statusCalls === 1) {
          return { status: 401, body: { code: "unauthenticated" } };
        }
        return { body: { usagePercent: 20, grokPlanLabel: "Pro" } };
      }
      if (url.pathname.startsWith("/aiserver.v1.DashboardService/")) {
        return { body: {} };
      }
      return undefined;
    };

    // Case 1: expired JWT with allowCredentialRefresh: false -> returns null, 0 refresh calls, 0 dashboard calls
    await signIn({ accessToken: expiredJwt, refreshToken: "r-expired" });
    expect(await adapter.inspectAccount({ allowCredentialRefresh: false })).toBeNull();
    expect(oauthRefreshCalls).toBe(0);
    expect(statusCalls).toBe(0);

    // Case 2: non-expired JWT gets 401 with allowCredentialRefresh: false -> returns null, 0 refresh calls
    await signIn({ accessToken: freshJwt, refreshToken: "r-valid" });
    return401OnFirst = true;
    statusCalls = 0;
    expect(await adapter.inspectAccount({ allowCredentialRefresh: false })).toBeNull();
    expect(oauthRefreshCalls).toBe(0);
    expect(statusCalls).toBe(1);

    // Case 3: allowCredentialRefresh: true (default) retries after refreshing on 401
    statusCalls = 0;
    const recovered = await adapter.inspectAccount({ refresh: true });
    expect(oauthRefreshCalls).toBe(1);
    expect(statusCalls).toBe(2);
    expect(recovered?.credits?.usedPercent).toBe(20);
  });

  it("supports synchronous credits/balance reads, cooldown vs refresh bypass, slot cache writeback, switch/logout invalidation, and turn-completed events", async () => {
    let usagePercent = 12;
    let statusCalls = 0;

    server.onHttp = (_req, url) => {
      if (url.pathname === "/aiserver.v1.DashboardService/GetSandUsageStatus") {
        statusCalls += 1;
        return {
          body: {
            usagePercent,
            grokPlanLabel: "SuperGrok",
            prepaidAvailableCents: 950,
            prepaidBalanceUnknown: false,
          },
        };
      }
      if (url.pathname === "/aiserver.v1.DashboardService/GetMe") {
        return { body: { email: "fetched-me@example.com" } };
      }
      if (url.pathname.startsWith("/aiserver.v1.DashboardService/")) {
        return { body: {} };
      }
      return undefined;
    };

    const jwtA = makeFakeJwt({ sub: "acct-a", exp: Math.floor(nowMs / 1000) + 3600 });
    const jwtB = makeFakeJwt({
      email: "acct-b@example.com",
      exp: Math.floor(nowMs / 1000) + 3600,
    });
    const loginA = await signIn({ accessToken: jwtA, refreshToken: "ra", label: "Slot A" });
    const slotAId = loginA.activeAccountId!;
    const versionA = adapter.accountCacheVersion();
    expect(versionA).toBe(`${slotAId}:${adapter.auth.credentialRevision}`);

    // Cold sync reads do zero I/O
    const reqsBeforeSync = server.requests.length;
    expect(adapter.credits()).toBeNull();
    expect(adapter.balance()).toBeNull();
    expect(server.requests.length).toBe(reqsBeforeSync);

    // First refresh fetches quota and writes back to slot metadata
    const credits1 = await adapter.refreshCredits();
    expect(credits1?.usedPercent).toBe(12);
    expect(adapter.credits()?.usedPercent).toBe(12);
    expect(adapter.balance()).toEqual({ amount: 9.5, currency: "USD" });
    expect(statusCalls).toBe(1);

    // Persisted into AuthSlotMetadata and exposed via auth.handle({ action: "status" })
    const authStatus = await adapter.auth.handle({
      harnessId: GROK_BOT_HARNESS_ID,
      action: "status",
    });
    const slotAAccount = authStatus.accounts.find((a) => a.id === slotAId);
    expect(slotAAccount?.email).toBe("fetched-me@example.com");
    expect(slotAAccount?.plan).toBe("SuperGrok");
    expect(slotAAccount?.cachedCredits?.usedPercent).toBe(12);
    expect(slotAAccount?.cachedBalance).toEqual({ amount: 9.5, currency: "USD" });
    expect(slotAAccount?.cachedQuotaUpdatedAt).toBe(new Date(nowMs).toISOString());

    // Cooldown window prevents redundant fetches; refresh: true bypasses cooldown
    usagePercent = 28;
    expect((await adapter.refreshBalance())?.amount).toBe(9.5);
    expect((await adapter.inspectAccount())?.credits?.usedPercent).toBe(12);
    expect(statusCalls).toBe(1);

    const forced = await adapter.inspectAccount({ refresh: true });
    expect(forced?.credits?.usedPercent).toBe(28);
    expect(statusCalls).toBe(2);

    // Adding & switching account invalidates cache and updates accountCacheVersion
    const loginB = await signIn({
      accessToken: jwtB,
      refreshToken: "rb",
      label: "Slot B",
      addAsNewSlot: true,
    });
    const slotBId = loginB.activeAccountId!;
    expect(slotBId).not.toBe(slotAId);
    expect(adapter.credits()).toBeNull();
    expect(adapter.balance()).toBeNull();
    expect(adapter.accountCacheVersion()).toBe(`${slotBId}:${adapter.auth.credentialRevision}`);

    // Open session on Slot B and complete a turn -> emits session.accountCredits.changed asynchronously
    usagePercent = 45;
    const opened = await adapter.open({
      kind: "resume",
      nativeRef: nativeSessionRefSchema.parse({
        harnessId: GROK_BOT_HARNESS_ID,
        nativeSessionId: "bot-1",
        formatVersion: 1,
      }),
      cwd: tempDir,
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;

    const collector = collectOutputs(opened.value);
    const watch = await server.waitForWatchStream(0);
    const turnId = hostTurnIdSchema.parse("turn-quota-1");
    expect(
      await opened.value.execute({
        type: "turn.start",
        turnId,
        input: [{ type: "text", text: "Hello Grok Bot" }],
      }),
    ).toEqual({ ok: true, value: { turnId } });

    watch.sendFrame({
      rows: {
        agent_id: "bot-1",
        generation: 1,
        entries: [
          {
            id: "a1",
            seq: "2",
            updated_seq: "2",
            role: "assistant",
            text: "Done",
            is_streaming: false,
          },
        ],
      },
    });
    watch.sendFrame({ agent_state: { agent_id: "bot-1", is_running: false } });

    await collector.waitFor(
      (list) =>
        list.some((o) => o.kind === "event" && o.event.type === "turn.completed") &&
        list.some((o) => o.kind === "event" && o.event.type === "session.accountCredits.changed"),
    );
    expect(adapter.credits()?.usedPercent).toBe(45);

    // Switch back to Slot A -> invalidates live cache and updates version again
    await adapter.auth.handle({
      harnessId: GROK_BOT_HARNESS_ID,
      action: "switchAccount",
      accountId: slotAId,
    });
    expect(adapter.credits()).toBeNull();
    expect(adapter.balance()).toBeNull();
    expect(adapter.accountCacheVersion()).toBe(`${slotAId}:${adapter.auth.credentialRevision}`);

    // Logout removes active slot -> accountCacheVersion changes and cache remains cleared
    await adapter.auth.handle({
      harnessId: GROK_BOT_HARNESS_ID,
      action: "logout",
      accountId: slotAId,
    });
    await adapter.auth.handle({
      harnessId: GROK_BOT_HARNESS_ID,
      action: "logout",
      accountId: slotBId,
    });
    expect(adapter.accountCacheVersion()).toBeNull();
    expect(adapter.credits()).toBeNull();
    expect(adapter.balance()).toBeNull();
  });

  it("clears cached GetMe email when replacing credentials in the same slot", async () => {
    let activeMeEmail = "old-account@example.com";
    let meCalls = 0;

    server.onHttp = (_req, url) => {
      if (url.pathname === "/aiserver.v1.DashboardService/GetSandUsageStatus") {
        return {
          body: {
            usagePercent: 18,
            grokPlanLabel: "SuperGrok",
          },
        };
      }
      if (url.pathname === "/aiserver.v1.DashboardService/GetMe") {
        meCalls += 1;
        return { body: { email: activeMeEmail } };
      }
      if (url.pathname.startsWith("/aiserver.v1.DashboardService/")) {
        return { body: {} };
      }
      return undefined;
    };

    const jwtOld = makeFakeJwt({ sub: "acct-old", exp: Math.floor(nowMs / 1000) + 3600 });
    const jwtNew = makeFakeJwt({ sub: "acct-new", exp: Math.floor(nowMs / 1000) + 3600 });

    const firstLogin = await signIn({
      accessToken: jwtOld,
      refreshToken: "r-old",
      label: "Shared Slot",
      addAsNewSlot: false,
    });
    const slotId = firstLogin.activeAccountId!;

    const firstSnapshot = await adapter.inspectAccount();
    expect(firstSnapshot?.email).toBe("old-account@example.com");
    expect(meCalls).toBe(1);

    // Re-login on the same slot with a different email-less token
    activeMeEmail = "new-account@example.com";
    const secondLogin = await signIn({
      accessToken: jwtNew,
      refreshToken: "r-new",
      label: "Shared Slot",
      addAsNewSlot: false,
    });
    expect(secondLogin.activeAccountId).toBe(slotId);

    const secondSnapshot = await adapter.inspectAccount();
    expect(meCalls).toBe(2);
    expect(secondSnapshot?.email).toBe("new-account@example.com");

    const authStatus = await adapter.auth.handle({
      harnessId: GROK_BOT_HARNESS_ID,
      action: "status",
    });
    expect(authStatus.accounts.find((a) => a.id === slotId)?.email).toBe("new-account@example.com");
  });
});
