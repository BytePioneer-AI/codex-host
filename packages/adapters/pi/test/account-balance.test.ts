import { describe, expect, it, vi } from "vitest";

import {
  fetchPiAccounts,
  projectBigModelQuota,
  projectDeepSeekBalance,
  projectSub2ApiUsage,
} from "../src/account-balance.js";

describe("Pi provider balance", () => {
  it("projects the first DeepSeek currency and refuses an invented percentage", () => {
    expect(
      projectDeepSeekBalance({
        balance_infos: [{ currency: "CNY", total_balance: "12.5" }],
      }),
    ).toEqual({
      label: "DeepSeek",
      balance: { amount: 12.5, currency: "CNY", label: "DeepSeek API" },
    });
    expect(projectDeepSeekBalance({ balance_infos: [] })).toBeNull();
    for (const amount of [null, "", " ", -1, "bad", Number.POSITIVE_INFINITY]) {
      expect(
        projectDeepSeekBalance({ balance_infos: [{ currency: "CNY", total_balance: amount }] }),
      ).toBeNull();
      expect(
        projectSub2ApiUsage({ mode: "unrestricted", balance: amount, unit: "USD" }, "wallet"),
      ).toBeNull();
    }
  });

  it("projects a sub2api wallet or key quota and skips unlimited subscriptions", () => {
    expect(
      projectSub2ApiUsage(
        {
          mode: "unrestricted",
          isValid: true,
          planName: "钱包余额",
          balance: 4.5,
          remaining: 4.5,
          unit: "USD",
        },
        "qingge",
      ),
    ).toEqual({
      label: "qingge",
      plan: "钱包余额",
      balance: { amount: 4.5, currency: "USD", label: "钱包余额" },
    });
    expect(
      projectSub2ApiUsage(
        { mode: "quota_limited", unit: "USD", quota: { remaining: "1.25" } },
        "qingge-2",
      ),
    ).toMatchObject({ label: "qingge-2", balance: { amount: 1.25, currency: "USD" } });
    expect(
      projectSub2ApiUsage(
        { mode: "unrestricted", remaining: -1, unit: "USD", planName: "订阅" },
        "sub",
      ),
    ).toBeNull();
    expect(projectSub2ApiUsage({ mode: "unrestricted", balance: 1 }, "qingge")).toBeNull();
    expect(projectSub2ApiUsage({ balance: 1, unit: "USD" }, "qingge")).toBeNull();
  });

  it("contacts only the selected Pi source even when other providers were absent from the last result", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ mode: "unrestricted", unit: "USD", balance: 12 }),
    );
    const readApiKey = vi.fn(async () => "deepseek-test");
    const readProviders = async () =>
      ["A", "B"].map((id) => ({
        id,
        apiKey: "test",
        baseUrl: `https://${id.toLowerCase()}.example.test`,
      }));
    const input = { fetch, readApiKey, readProviders };
    const result = await fetchPiAccounts({ ...input, billingSourceId: "provider:A" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith("https://a.example.test/v1/usage", expect.anything());
    expect(readApiKey).not.toHaveBeenCalled();
    expect(result[0]?.label).toBe("A");
    fetch.mockClear();
    expect(await fetchPiAccounts({ ...input, billingSourceId: "provider:gone" })).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    await fetchPiAccounts({ ...input, billingSourceId: "native:deepseek" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith("https://api.deepseek.com/user/balance", expect.anything());
  });

  it("discards a late Pi response when its configured account has changed", async () => {
    let apiKey = "original";
    const fetch = vi.fn(async () => {
      apiKey = "replacement";
      return Response.json({ mode: "unrestricted", unit: "USD", balance: 12 });
    });
    const result = await fetchPiAccounts({
      fetch,
      billingSourceId: "provider:A",
      readProviders: async () => [{ id: "A", apiKey, baseUrl: "https://a.example.test" }],
    });
    expect(result).toEqual([]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("reads each custom Provider key only from that Provider origin", async () => {
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.example.test/v1/usage");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-test");
      return new Response(
        JSON.stringify({
          mode: "unrestricted",
          isValid: true,
          planName: "钱包余额",
          balance: 8,
          unit: "USD",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    });
    await expect(
      fetchPiAccounts({
        fetch: fetchImpl,
        readApiKey: async () => undefined,
        readProviders: async () => [
          { id: "qingge", apiKey: "sk-test", baseUrl: "https://api.example.test/v1" },
          { id: "blank", apiKey: "", baseUrl: "https://api.example.test" },
        ],
      }),
    ).resolves.toEqual([
      {
        label: "qingge",
        billingSourceId: "provider:qingge",
        plan: "钱包余额",
        balance: { amount: 8, currency: "USD", label: "钱包余额" },
      },
    ]);
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});

describe("Pi Zhipu provider quota", () => {
  const bigModelPayload = {
    code: 200,
    msg: "",
    success: true,
    data: {
      level: "max",
      limits: [
        { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 15, nextResetTime: 1766000000000 },
        { type: "TOKENS_LIMIT", unit: 6, number: 1, percentage: 90, nextResetTime: 1766500000000 },
        {
          type: "TIME_LIMIT",
          unit: 5,
          number: 1,
          usage: 4000,
          currentValue: 252,
          percentage: 6.3,
          nextResetTime: 1767190400000,
          usageDetails: [{ modelCode: "glm-4.7", usage: 252 }],
        },
      ],
    },
  };

  it("projects Coding Plan windows with the 5-hour window leading", () => {
    expect(projectBigModelQuota(bigModelPayload, "zhipu-glm")).toEqual({
      label: "zhipu-glm",
      plan: "max",
      credits: {
        usedPercent: 15,
        periodType: "five_hour",
        resetsAt: new Date(1766000000000).toISOString(),
        productUsage: [
          {
            product: "7-day window",
            periodType: "seven_day",
            usagePercent: 90,
            resetsAt: new Date(1766500000000).toISOString(),
          },
          {
            product: "Monthly tool calls",
            periodType: "monthly",
            scope: {
              id: "tool_calls",
              label: "Tool calls",
              localizations: { en: { label: "Tool calls" }, "zh-CN": { label: "工具调用" } },
            },
            used: 252,
            limit: 4000,
            unit: "calls",
            usagePercent: 6.3,
            resetsAt: new Date(1767190400000).toISOString(),
          },
        ],
      },
    });
    expect(projectBigModelQuota({ success: false }, "zhipu-glm")).toBeNull();
    expect(projectBigModelQuota({ success: true, data: { limits: [] } }, "zhipu-glm")).toBeNull();
    expect(projectBigModelQuota(bigModelPayload, "  ")).toBeNull();
    // API array order does not decide the leading window, CREDIT_LIMIT windows
    // count as token windows, and an out-of-range nextResetTime drops resetsAt
    // instead of throwing.
    expect(
      projectBigModelQuota(
        {
          code: 200,
          success: true,
          data: {
            planName: "GLM Coding Plan",
            limits: [
              { type: "TIME_LIMIT", unit: 5, percentage: 6.3, usage: 4000, currentValue: 252 },
              { type: "CREDIT_LIMIT", unit: 6, percentage: 90 },
              {
                type: "CREDIT_LIMIT",
                unit: 3,
                percentage: 15,
                nextResetTime: 1000000000000000000000,
              },
            ],
          },
        },
        "zhipu-glm",
      ),
    ).toEqual({
      label: "zhipu-glm",
      plan: "GLM Coding Plan",
      credits: {
        usedPercent: 15,
        periodType: "five_hour",
        productUsage: [
          { product: "7-day window", periodType: "seven_day", usagePercent: 90 },
          {
            product: "Monthly tool calls",
            periodType: "monthly",
            scope: {
              id: "tool_calls",
              label: "Tool calls",
              localizations: { en: { label: "Tool calls" }, "zh-CN": { label: "工具调用" } },
            },
            used: 252,
            limit: 4000,
            unit: "calls",
            usagePercent: 6.3,
          },
        ],
      },
    });
  });

  it("routes Zhipu providers to the Coding Plan endpoint and others to sub2api", async () => {
    const requests: Array<{ url: string; authorization: string | null }> = [];
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const target = String(url);
      const authorization = new Headers(init?.headers).get("authorization");
      requests.push({ url: target, authorization });
      if (target.includes("monitor/usage")) {
        return new Response(JSON.stringify(bigModelPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({ mode: "unrestricted", balance: 1, unit: "USD" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    await expect(
      fetchPiAccounts({
        fetch: fetchImpl,
        readApiKey: async () => undefined,
        readProviders: async () => [
          {
            id: "zhipu-glm",
            apiKey: "raw-zhipu-key",
            baseUrl: "https://open.bigmodel.cn/api/anthropic",
          },
          { id: "qingge", apiKey: "sk-test", baseUrl: "https://api.example.test/v1" },
        ],
      }),
    ).resolves.toEqual([
      {
        label: "zhipu-glm",
        billingSourceId: "provider:zhipu-glm",
        plan: "max",
        credits: {
          usedPercent: 15,
          periodType: "five_hour",
          resetsAt: new Date(1766000000000).toISOString(),
          productUsage: [
            {
              product: "7-day window",
              periodType: "seven_day",
              usagePercent: 90,
              resetsAt: new Date(1766500000000).toISOString(),
            },
            {
              product: "Monthly tool calls",
              periodType: "monthly",
              scope: {
                id: "tool_calls",
                label: "Tool calls",
                localizations: { en: { label: "Tool calls" }, "zh-CN": { label: "工具调用" } },
              },
              used: 252,
              limit: 4000,
              unit: "calls",
              usagePercent: 6.3,
              resetsAt: new Date(1767190400000).toISOString(),
            },
          ],
        },
      },
      {
        label: "qingge",
        billingSourceId: "provider:qingge",
        balance: { amount: 1, currency: "USD", label: "qingge" },
      },
    ]);
    const zhipu = requests.find((request) => request.url.includes("open.bigmodel.cn"));
    expect(zhipu?.url).toBe("https://open.bigmodel.cn/api/monitor/usage/quota/limit");
    expect(zhipu?.authorization).toBe("raw-zhipu-key");
  });

  it("omits a Zhipu provider whose quota query fails instead of throwing", async () => {
    const fetchImpl = vi.fn(async () => new Response("boom", { status: 500 }));
    await expect(
      fetchPiAccounts({
        fetch: fetchImpl,
        readApiKey: async () => undefined,
        readProviders: async () => [
          { id: "zhipu-glm", apiKey: "raw-zhipu-key", baseUrl: "https://open.bigmodel.cn" },
        ],
      }),
    ).resolves.toEqual([]);
  });
});
