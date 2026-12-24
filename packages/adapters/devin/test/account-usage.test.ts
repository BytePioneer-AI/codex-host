import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEVIN_CREDITS_REFRESH_COOLDOWN_MS,
  DevinAccountQuota,
  fetchDevinAccount,
  projectDevinUserStatus,
} from "../src/account-usage.js";
import { devinCredentials } from "../src/credentials.js";

/** Sanitized GetUserStatus Connect JSON observed for a Devin Pro quota plan. */
const userStatus = (
  planInfo: Record<string, unknown> = {},
  planStatus: Record<string, unknown> = {
    dailyQuotaRemainingPercent: 88,
    weeklyQuotaRemainingPercent: 94,
    dailyQuotaResetAtUnix: "1796803200",
    weeklyQuotaResetAtUnix: "1797148800",
  },
) => ({
  userStatus: {
    email: "devin@example.com",
    planStatus: {
      planInfo: {
        teamsTier: "TEAMS_TIER_DEVIN_PRO",
        planName: "Pro",
        isDevin: true,
        billingStrategy: "BILLING_STRATEGY_QUOTA",
        ...planInfo,
      },
      availablePromptCredits: -1,
      ...planStatus,
    },
  },
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("Devin account usage", () => {
  it("projects native remaining percentages into used daily and weekly windows", () => {
    expect(projectDevinUserStatus(userStatus())).toEqual({
      email: "devin@example.com",
      plan: "Pro",
      credits: {
        usedPercent: 12,
        label: "Daily limit",
        localizations: { es: { label: "Cuota diaria" }, "zh-CN": { label: "日额度" } },
        periodType: "daily",
        resetsAt: "2026-12-09T08:00:00.000Z",
        productUsage: [
          {
            product: "Weekly limit",
            periodType: "weekly",
            usagePercent: 6,
            resetsAt: "2026-12-13T08:00:00.000Z",
          },
        ],
      },
    });
  });

  it.each([
    [
      "an exhausted window whose zero percentage proto3 JSON omitted",
      userStatus({ hideDailyQuota: true }, { weeklyQuotaResetAtUnix: "1797148800" }),
      { usedPercent: 100, periodType: "weekly", resetsAt: "2026-12-13T08:00:00.000Z" },
    ],
    [
      "the weekly window alone when the plan hides the daily one",
      userStatus(
        { hideDailyQuota: true },
        { dailyQuotaRemainingPercent: 100, weeklyQuotaRemainingPercent: 40 },
      ),
      { usedPercent: 60, periodType: "weekly" },
    ],
  ])("keeps %s", (_name, body, credits) => {
    expect(projectDevinUserStatus(body)?.credits).toEqual(credits);
  });

  it.each([
    ["credits billing", userStatus({ billingStrategy: "BILLING_STRATEGY_CREDITS" })],
    ["ACU billing", userStatus({ billingStrategy: "BILLING_STRATEGY_ACU" })],
    ["a quota plan without quota fields", userStatus({}, {})],
    ["both windows hidden", userStatus({ hideDailyQuota: true, hideWeeklyQuota: true })],
    ["an out-of-range percentage", userStatus({}, { weeklyQuotaRemainingPercent: 140 })],
    ["an unrelated body", {}],
  ])("reports no account for %s", (_name, body) => {
    expect(projectDevinUserStatus(body)).toBeNull();
  });

  it("calls the CLI's GetUserStatus on its api_server_url and isolates failures", async () => {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json(userStatus()));
    const call = (apiServerUrl?: string) =>
      fetchDevinAccount(
        { apiKey: "native-key", ...(apiServerUrl ? { apiServerUrl } : {}) },
        { fetch: fetch as typeof globalThis.fetch },
      );
    await expect(call("https://devin.example.com/api/")).resolves.toMatchObject({ plan: "Pro" });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(
      "https://devin.example.com/api/exa.seat_management_pb.SeatManagementService/GetUserStatus",
    );
    expect(init).toMatchObject({
      redirect: "error",
      headers: { "Content-Type": "application/json" },
    });
    expect(JSON.parse(String(init?.body))).toMatchObject({
      metadata: { apiKey: "native-key", ideName: "codexhost", extensionName: "codexhost" },
    });

    fetch.mockResolvedValueOnce(json({ code: "invalid_argument" }, 400));
    await expect(call()).resolves.toBeNull();
    expect(fetch.mock.calls[1]![0]).toBe(
      "https://server.codeium.com/exa.seat_management_pb.SeatManagementService/GetUserStatus",
    );
    fetch.mockResolvedValueOnce(json({}, 429));
    await expect(call()).rejects.toThrow("HTTP 429");
    fetch.mockResolvedValueOnce(new Response("<html>", { status: 200 }));
    await expect(call()).rejects.toThrow();
    fetch.mockClear();
    await expect(call("http://devin.example.com")).resolves.toBeNull();
    await expect(call("https://user:secret@devin.example.com")).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("caches credits per stored login, keeps them across transient failures and drops them when the login changes", async () => {
    let apiKey: string | undefined = "first";
    let now = 0;
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json(userStatus()));
    const environment: NodeJS.ProcessEnv = {};
    const quota = new DevinAccountQuota({
      environment,
      readCredentials: async () => (apiKey ? { apiKey, source: "file" } : undefined),
      fetch: fetch as typeof globalThis.fetch,
      now: () => now,
    });
    expect(quota.credits()).toBeNull();
    await expect(quota.refresh()).resolves.toMatchObject({ usedPercent: 12 });
    await quota.refresh();
    expect(fetch).toHaveBeenCalledTimes(1);

    now += DEVIN_CREDITS_REFRESH_COOLDOWN_MS;
    fetch.mockRejectedValueOnce(new Error("offline"));
    await expect(quota.refresh()).resolves.toMatchObject({ usedPercent: 12 });

    apiKey = "second";
    fetch.mockResolvedValueOnce(json({ code: "invalid_argument" }, 400));
    await expect(quota.refresh()).resolves.toBeNull();

    apiKey = undefined;
    await expect(quota.inspect()).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["a Host key override", { apiKey: "override", source: "environment" as const }, {}],
    [
      "the CLI's WINDSURF_API_KEY",
      { apiKey: "stored", source: "file" as const },
      { WINDSURF_API_KEY: "override" },
    ],
  ])("does not attribute %s to the stored login", async (_name, credentials, environment) => {
    const fetch = vi.fn();
    const quota = new DevinAccountQuota({
      environment,
      readCredentials: async () => credentials,
      fetch: fetch as typeof globalThis.fetch,
    });
    await expect(quota.inspect()).resolves.toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("Devin credentials", () => {
  let root: string | undefined;
  afterEach(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  it("reads Windows credentials from %APPDATA%\\devin", async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "devin-credentials-"));
    await mkdir(path.join(root, "devin"));
    await writeFile(
      path.join(root, "devin", "credentials.toml"),
      'windsurf_api_key = "native-key"\napi_server_url = "https://server.example.com"\n',
    );
    await expect(
      devinCredentials({ APPDATA: root, XDG_DATA_HOME: path.join(root, "unused") }, "win32"),
    ).resolves.toEqual({
      apiKey: "native-key",
      source: "file",
      apiServerUrl: "https://server.example.com",
    });
    await expect(devinCredentials({ XDG_DATA_HOME: root }, "linux")).resolves.toMatchObject({
      apiKey: "native-key",
    });
    await expect(
      devinCredentials({ APPDATA: root, DEVIN_API_KEY: " env-key " }, "win32"),
    ).resolves.toEqual({
      apiKey: "env-key",
      source: "environment",
    });
  });
});
