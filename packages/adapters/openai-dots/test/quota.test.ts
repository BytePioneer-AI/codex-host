// SPDX-License-Identifier: LGPL-3.0-only

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CodexReadOnlyAuthProvider,
  OpenAiDotsQuotaController,
  parseWhamUsageToAccountSnapshot,
} from "../src/index.js";
import { MockDotsServer, createMockJwt } from "./mock-dots-server.js";

describe("OpenAI Dots read-only WHAM quota controller", () => {
  const tempDirs: string[] = [];
  const servers: MockDotsServer[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function createAuthDir(token: string, accountId = "acct-quota") {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-dots-quota-"));
    tempDirs.push(dir);
    const file = path.join(dir, "auth.json");
    await writeFile(
      file,
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: token, account_id: accountId },
      }),
      "utf8",
    );
    return { dir, file };
  }

  it("maps WHAM usage payload with primary/secondary windows, plan, credits, and reset credits", () => {
    const snapshot = parseWhamUsageToAccountSnapshot(
      {
        email: "dev@example.com",
        plan_type: "team",
        rate_limit: {
          primary_window: {
            used_percent: 26,
            limit_window_seconds: 18_000,
            reset_at: 1_800_000_000,
          },
          secondary_window: {
            used_percent: 4,
            limit_window_seconds: 604_800,
            reset_at: 1_800_500_000,
          },
        },
        credits: { has_credits: true, unlimited: false, balance: 42.5 },
        rate_limit_reset_credits: { available_count: 2 },
      },
      { nowMs: 1_799_999_000_000 },
    );

    expect(snapshot).not.toBeNull();
    expect(snapshot?.email).toBe("dev@example.com");
    expect(snapshot?.plan).toBe("Business");
    expect(snapshot?.credits?.periodType).toBe("five_hour");
    expect(snapshot?.credits?.usedPercent).toBe(26);
    expect(snapshot?.credits?.productUsage?.[0]).toMatchObject({
      periodType: "seven_day",
      usagePercent: 4,
    });
    expect(snapshot?.credits?.creditBalance).toEqual({ balance: 42.5 });
    expect(snapshot?.credits?.resetCredits).toEqual({ availableCount: 2 });
  });

  it("caches within TTL, deduplicates concurrent fetches, and bypasses cache on refresh", async () => {
    let nowMs = 1_799_000_000_000;
    const token = createMockJwt({
      accountId: "acct-quota",
      email: "user@example.com",
      expSeconds: Math.floor(nowMs / 1000) + 3600,
    });
    const { dir } = await createAuthDir(token);
    const server = new MockDotsServer({ validTokens: [token] });
    await server.start();
    servers.push(server);

    const onCreditsChanged = vi.fn();
    const auth = new CodexReadOnlyAuthProvider({
      environment: { CODEX_HOME: dir },
      now: () => new Date(nowMs),
    });
    const quota = new OpenAiDotsQuotaController({
      auth,
      baseUrl: server.baseUrl,
      ttlMs: 60_000,
      now: () => new Date(nowMs),
      onCreditsChanged,
    });

    try {
      // Single-flight deduplication: two concurrent calls issue only one HTTP GET.
      const [a, b] = await Promise.all([quota.inspectAccount(), quota.inspectAccount()]);
      expect(a?.credits?.usedPercent).toBe(25);
      expect(b?.credits?.usedPercent).toBe(25);
      expect(server.receivedRequests).toHaveLength(1);
      expect(quota.credits()?.usedPercent).toBe(25);
      expect(onCreditsChanged).toHaveBeenCalledTimes(1);

      // Within TTL: serves cached snapshot with 0 additional requests.
      nowMs += 10_000;
      const c = await quota.inspectAccount();
      expect(c?.credits?.usedPercent).toBe(25);
      expect(server.receivedRequests).toHaveLength(1);

      // Explicit refresh bypasses TTL and emits change when quota updates.
      server.whamPayload = {
        ...server.whamPayload,
        rate_limit: {
          primary_window: {
            used_percent: 38,
            limit_window_seconds: 18_000,
            reset_at: 1_800_000_000,
          },
        },
      };
      const refreshed = await quota.refreshCredits();
      expect(refreshed?.usedPercent).toBe(38);
      expect(server.receivedRequests).toHaveLength(2);
      expect(onCreditsChanged).toHaveBeenCalledTimes(2);
    } finally {
      quota.close();
    }
  });

  it("backs off on 429 (honoring Retry-After) and clears cache on persistent 401", async () => {
    let nowMs = 1_799_000_000_000;
    const token = createMockJwt({
      accountId: "acct-quota",
      expSeconds: Math.floor(nowMs / 1000) + 3600,
    });
    const { dir } = await createAuthDir(token);
    const server = new MockDotsServer({ validTokens: [token] });
    await server.start();
    servers.push(server);

    const auth = new CodexReadOnlyAuthProvider({
      environment: { CODEX_HOME: dir },
      now: () => new Date(nowMs),
    });
    const quota = new OpenAiDotsQuotaController({
      auth,
      baseUrl: server.baseUrl,
      ttlMs: 5_000,
      now: () => new Date(nowMs),
    });

    try {
      // Seed cache first.
      expect((await quota.inspectAccount())?.credits?.usedPercent).toBe(25);
      expect(server.receivedRequests).toHaveLength(1);

      // 429 with Retry-After: 120s -> returns cached snapshot and stays in cooldown.
      nowMs += 10_000;
      server.whamStatus = 429;
      server.whamRetryAfter = "120";
      const during429 = await quota.inspectAccount();
      expect(during429?.credits?.usedPercent).toBe(25);
      expect(server.receivedRequests).toHaveLength(2);

      // Still inside 120s cooldown -> does NOT hit upstream again.
      nowMs += 60_000;
      await quota.inspectAccount();
      expect(server.receivedRequests).toHaveLength(2);

      // Force refresh with 401 (unchanged token) -> clears cache and returns null.
      server.validTokens.clear();
      server.validTokens.add("other-token");
      const after401 = await quota.inspectAccount({ refresh: true });
      expect(after401).toBeNull();
      expect(quota.credits()).toBeNull();
    } finally {
      quota.close();
    }
  });
});
