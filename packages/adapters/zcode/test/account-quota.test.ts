import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectStartPlanBalance } from "../src/account.js";
import { ZcodeAccountQuota } from "../src/account-quota.js";
import { ZcodeAdapter } from "../src/adapter.js";
import { readCredentials } from "../src/credentials.js";
import type { ZcodeInstallation } from "../src/installation.js";
import {
  PersonalCodingPlanAccount,
  projectPersonalCodingPlanQuota,
} from "../src/personal-coding-plan.js";

const SECRET = "fixture-only";
const JWT = "synthetic.jwt.value";
const CODING_KEY = "coding-plan-key";
const DEVICE_MID = "fixture-device-mid";
const CODING_PROVIDER_ID = "account:zai-individual-coding-plan";

function encrypt(value: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", createHash("sha256").update(SECRET).digest(), iv);
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return `enc:v1:${[iv, cipher.getAuthTag(), data].map((b) => b.toString("base64url")).join(".")}`;
}

const builtin = {
  schemaVersion: 1,
  revision: 30,
  config: {
    providerConfigRules: {
      providerRules: [
        {
          providerId: "account:zai-start-plan",
          config: {
            builtinModelIds: ["GLM-5.3"],
            access: { type: "zhipu-account", mode: "start-plan", accountType: "zai" },
          },
        },
        {
          providerId: CODING_PROVIDER_ID,
          config: {
            builtinModelIds: ["GLM-5.3"],
            access: { type: "zhipu-account", mode: "individual-coding-plan", accountType: "zai" },
          },
        },
      ],
    },
    modelConfigRules: {},
  },
};

const startPayload = {
  code: 0,
  data: {
    server_time: 1_700_000_000,
    plans: [
      {
        plan_id: "zcode-v3-start-plan-global",
        name: "ZCODE GLOBAL BUILD",
        status: "active",
        ends_at: 1_800_000_000,
      },
    ],
    balances: [
      {
        plan_id: "zcode-v3-start-plan-global",
        entitlement_id: "ent-glm",
        show_name: "GLM-5.3",
        capabilities: ["model:glm-5.3"],
        total_units: 300_000_000,
        used_units: 200_485_508,
        remaining_units: 99_514_492,
        expires_at: 1_800_000_000,
      },
      {
        plan_id: "zcode-v3-start-plan-global",
        entitlement_id: "ent-flash",
        show_name: "GLM-5.3-Flash",
        capabilities: ["model:glm-5.3-flash"],
        total_units: 100,
        remaining_units: 90,
      },
    ],
  },
};

const codingPayload = {
  success: true,
  data: {
    level: "pro",
    limits: [
      {
        type: "TOKENS_LIMIT",
        unit: 3,
        number: 24,
        percentage: 99,
        nextResetTime: 1766000000000,
      },
      {
        type: "TOKENS_LIMIT",
        unit: 3,
        number: 5,
        percentage: 12.5,
        nextResetTime: 1766000000000,
      },
      {
        type: "TOKENS_LIMIT",
        unit: 6,
        number: 1,
        percentage: 40,
        nextResetTime: 1766500000000,
      },
      {
        type: "TIME_LIMIT",
        unit: 5,
        number: 1,
        percentage: 6.3,
        usage: 1000,
        currentValue: 63,
        nextResetTime: 1767190400000,
      },
    ],
  },
};

describe("ZCode Start Plan balance projection", () => {
  it("leads with the tightest grant and reports the rest as windows, without a reset time", () => {
    const snapshot = projectStartPlanBalance(startPayload.data, "Z.AI");
    expect(snapshot?.label).toBe("Z.AI");
    expect(snapshot?.plan).toBe("ZCODE GLOBAL BUILD");
    expect(snapshot?.credits?.periodType).toBe("unknown");
    expect(snapshot?.credits?.used).toBe(200_485_508);
    expect(snapshot?.credits?.limit).toBe(300_000_000);
    expect(snapshot?.credits?.unit).toBe("tokens");
    expect(snapshot?.credits?.usedPercent).toBeCloseTo(66.82850266666667);
    expect(snapshot?.credits?.resetsAt).toBeUndefined();
    expect(snapshot?.credits?.label).toBe("ZCODE GLOBAL BUILD · GLM-5.3");
    expect(snapshot?.credits?.scope).toEqual({ id: "ent-glm", label: "GLM-5.3" });
    expect(snapshot?.credits?.productUsage).toEqual([
      {
        product: "ZCODE GLOBAL BUILD · GLM-5.3-Flash",
        periodType: "unknown",
        scope: { id: "ent-flash", label: "GLM-5.3-Flash" },
        used: 10,
        limit: 100,
        unit: "tokens",
        usagePercent: 10,
      },
    ]);
  });

  it("returns null for expired plans and for balances without counters", () => {
    expect(
      projectStartPlanBalance(
        {
          server_time: 1_800_000_001,
          plans: startPayload.data.plans,
          balances: startPayload.data.balances,
        },
        "Z.AI",
      ),
    ).toBeNull();
    expect(
      projectStartPlanBalance(
        {
          plans: startPayload.data.plans,
          balances: [{ plan_id: "zcode-v3-start-plan-global", capabilities: ["model:glm-5.3"] }],
        },
        "Z.AI",
      ),
    ).toBeNull();
  });
});

describe("ZCode Personal Coding Plan quota projection", () => {
  it("assembles 5-hour, 7-day and tool-call windows and ignores a mismatched hour count", () => {
    const snapshot = projectPersonalCodingPlanQuota(codingPayload, "Z.AI");
    expect(snapshot).toEqual({
      label: "Z.AI",
      plan: "pro",
      credits: {
        usedPercent: 12.5,
        periodType: "five_hour",
        resetsAt: new Date(1766000000000).toISOString(),
        productUsage: [
          {
            product: "7-day window",
            periodType: "seven_day",
            usagePercent: 40,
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
            used: 63,
            limit: 1000,
            unit: "calls",
            usagePercent: 6.3,
            resetsAt: new Date(1767190400000).toISOString(),
          },
        ],
      },
    });
    expect(projectPersonalCodingPlanQuota({ success: false }, "Z.AI")).toBeNull();
  });
});

describe("ZcodeAccountQuota", () => {
  let root: string;
  let installation: ZcodeInstallation;
  let environment: NodeJS.ProcessEnv;
  let nowMs: number;
  let calls: Array<{
    url: string;
    method: string;
    authorization: string | undefined;
    deviceMid: string | undefined;
  }>;

  const PROJECT_TOKEN = "synthetic-project-token";
  const quotaFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({
      url,
      method: init?.method ?? "GET",
      authorization: headers.get("authorization") ?? undefined,
      deviceMid: headers.get("x-device-mid") ?? undefined,
    });
    if (url.includes("/api/v1/zcode-plan/billing/balance"))
      return new Response(JSON.stringify(startPayload), { status: 200 });
    if (url.includes("/api/monitor/usage/quota/limit"))
      return new Response(JSON.stringify(codingPayload), { status: 200 });
    if (url.includes("/access_tokens"))
      return new Response(
        JSON.stringify({
          code: 200,
          success: true,
          data: {
            accessToken: PROJECT_TOKEN,
            tokenType: "Bearer",
            expiresIn: 3600,
            expiresAt: Date.now() / 1000 + 3600,
          },
        }),
        { status: 200 },
      );
    throw new Error(`unexpected fetch ${url}`);
  }) as typeof fetch;

  const writeCredentials = async (jwt: string) => {
    await writeFile(
      path.join(installation.dataRoot, "credentials.json"),
      JSON.stringify({
        "oauth:active_provider": encrypt("zai"),
        "oauth:zai:user_info": encrypt(
          JSON.stringify({ id: "user-1", username: "u", displayName: "U" }),
        ),
        zcodejwttoken: encrypt(jwt),
        [`account-provider:coding-plan:${CODING_PROVIDER_ID}:account:${encodeURIComponent("user-1")}:api-key`]:
          encrypt(CODING_KEY),
      }),
    );
  };

  const writeProjectCredentials = async (jwt: string = JWT) => {
    const locationKey = `project-key-location:v1:${encodeURIComponent(
      JSON.stringify(["https://api.z.ai", "zai", "user-1", null, 1, "non-team"]),
    )}`;
    await writeFile(
      path.join(installation.dataRoot, "credentials.json"),
      JSON.stringify({
        "oauth:active_provider": encrypt("zai"),
        "oauth:zai:user_info": encrypt(
          JSON.stringify({ id: "user-1", username: "u", displayName: "U" }),
        ),
        "oauth:zai:access_token": encrypt("synthetic-login-token"),
        "oauth:session_revision": encrypt("rev-1"),
        zcodejwttoken: encrypt(jwt),
        [locationKey]: encrypt(
          JSON.stringify({
            organizationId: "org-one",
            projectId: "project-one",
            apiKeyId: "key-one",
          }),
        ),
      }),
    );
  };

  const writeZaiCnProjectCredentials = async (cnUserId = "cn-user-1") => {
    const locationKey = `project-key-location:v1:${encodeURIComponent(
      JSON.stringify(["https://bigmodel.cn", "bigmodel", "bm-customer-1", null, 1, "non-team"]),
    )}`;
    await writeFile(
      installation.builtinProviderConfig,
      JSON.stringify({
        schemaVersion: 1,
        revision: 31,
        config: {
          providerConfigRules: {
            providerRules: [
              {
                providerId: "account:bigmodel-start-plan",
                config: {
                  builtinModelIds: ["GLM-5.3"],
                  access: { type: "zhipu-account", mode: "start-plan", accountType: "bigmodel" },
                },
              },
              {
                providerId: "account:bigmodel-individual-coding-plan",
                config: {
                  builtinModelIds: ["GLM-5.3"],
                  access: {
                    type: "zhipu-account",
                    mode: "individual-coding-plan",
                    accountType: "bigmodel",
                  },
                },
              },
            ],
          },
          modelConfigRules: {},
        },
      }),
    );
    await writeFile(
      path.join(installation.dataRoot, "setting.json"),
      JSON.stringify({
        providerFamilyDomain: "bigmodel",
        providerFamilyConnectionSelections: { bigmodel: { kind: "individual-coding-plan" } },
      }),
    );
    await writeFile(
      path.join(installation.dataRoot, "credentials.json"),
      JSON.stringify({
        "oauth:active_provider": encrypt("zai_cn"),
        "oauth:zai_cn:user_info": encrypt(
          JSON.stringify({ id: cnUserId, username: "cn", displayName: "CN" }),
        ),
        "oauth:zai_cn:access_token": encrypt("synthetic-cn-token"),
        "oauth:linked_bigmodel": encrypt(
          JSON.stringify({
            userId: "cn-user-1",
            customerId: "bm-customer-1",
            accessToken: "synthetic-linked-bigmodel-token",
          }),
        ),
        "oauth:session_revision": encrypt("rev-cn-1"),
        zcodejwttoken: encrypt(JWT),
        [locationKey]: encrypt(
          JSON.stringify({
            organizationId: "org-bm",
            projectId: "project-bm",
            apiKeyId: "key-bm",
          }),
        ),
      }),
    );
  };

  const quota = () =>
    new ZcodeAccountQuota({
      environment,
      fetch: quotaFetch,
      now: () => nowMs,
      resolveInstallation: async () => installation,
    });

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "zcode-quota-test-"));
    const dataRoot = path.join(root, ".zcode", "v2");
    await mkdir(dataRoot, { recursive: true });
    const builtinPath = path.join(root, "zcode-builtin.json");
    await writeFile(builtinPath, JSON.stringify(builtin));
    await writeFile(
      path.join(dataRoot, "setting.json"),
      JSON.stringify({
        providerFamilyDomain: "zai",
        providerFamilyConnectionSelections: { zai: { kind: "individual-coding-plan" } },
      }),
    );
    await writeFile(
      path.join(dataRoot, "telemetry-state.json"),
      JSON.stringify({ deviceMid: DEVICE_MID }),
    );
    installation = {
      runtime: path.join(root, "ZCode Helper"),
      version: "9.9.9",
      cli: path.join(root, "zcode.cjs"),
      builtinProviderConfig: builtinPath,
      personalProviderConfig: path.join(dataRoot, "provider_config.json"),
      dataRoot,
    };
    await writeCredentials(JWT);
    environment = {
      HOME: root,
      ZCODE_CREDENTIAL_SECRET: SECRET,
      ZCODE_DESKTOP_HOME_DIR: root,
    };
    nowMs = 1_000_000;
    calls = [];
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  it("queries the selected Coding Plan and the Start Plan, each with its own credential", async () => {
    const accountQuota = quota();
    const accounts = await accountQuota.inspectAccounts();
    expect(accounts.map((account) => account.plan)).toEqual(["pro", "ZCODE GLOBAL BUILD"]);
    expect(accounts.map((account) => account.billingSourceId)).toEqual([
      "individual-coding-plan",
      "start-plan",
    ]);
    expect(accountQuota.credits()).toEqual(accounts[0]?.credits);
    const codingCall = calls.find((call) => call.url.includes("/api/monitor/usage/quota/limit"));
    expect(codingCall?.url).toContain("https://api.z.ai/api/monitor/usage/quota/limit");
    expect(codingCall?.authorization).toBe(CODING_KEY);
    const startCall = calls.find((call) => call.url.includes("/billing/balance"));
    expect(startCall?.authorization).toBe(`Bearer ${JWT}`);
    expect(startCall?.deviceMid).toBe(DEVICE_MID);
  });

  it("isolates Start and Coding Plan inspections even when both are in flight", async () => {
    const adapter = new ZcodeAdapter({
      environment,
      fetch: quotaFetch,
      resolveInstallation: async () => installation,
    });
    try {
      const read = (billingSourceId: string) =>
        adapter.inspectAccounts({ refresh: true, billingSourceId });
      const [start, coding] = await Promise.all([
        read("start-plan"),
        read("individual-coding-plan"),
      ]);
      expect(start.map((row) => row.billingSourceId)).toEqual(["start-plan"]);
      expect(coding.map((row) => row.billingSourceId)).toEqual(["individual-coding-plan"]);
      expect(calls).toHaveLength(2);
      calls = [];
      await read("start-plan");
      expect(calls.map(({ url }) => new URL(url).pathname)).toEqual([
        "/api/v1/zcode-plan/billing/balance",
      ]);
      expect(adapter.credits()).toEqual(coding[0]?.credits);
      calls = [];
      await read("individual-coding-plan");
      expect(calls.map(({ url }) => new URL(url).pathname)).toEqual([
        "/api/monitor/usage/quota/limit",
      ]);
      calls = [];
      expect(await read("unknown")).toEqual([]);
      expect(calls).toEqual([]);
      // A partial inspection must not cool down the first full refresh.
      await adapter.refreshCredits();
      expect(calls).toHaveLength(2);
    } finally {
      await adapter.close();
    }
  });

  it("omits the Coding Plan when another connection is selected, and stays signed-out cleanly", async () => {
    await writeFile(
      path.join(installation.dataRoot, "setting.json"),
      JSON.stringify({ providerFamilyDomain: "bigmodel" }),
    );
    const accountQuota = quota();
    expect((await accountQuota.inspectAccounts()).map((account) => account.plan)).toEqual([
      "ZCODE GLOBAL BUILD",
    ]);
    expect(calls.some((call) => call.url.includes("quota/limit"))).toBe(false);

    await writeFile(path.join(installation.dataRoot, "credentials.json"), JSON.stringify({}));
    calls = [];
    expect(await accountQuota.inspectAccounts()).toEqual([]);
    expect(accountQuota.credits()).toBeNull();
    expect(calls).toEqual([]);
  });

  it("cools `refreshCredits` down for 60s but re-reads immediately after an account change", async () => {
    const accountQuota = quota();
    await accountQuota.inspectAccounts();
    const settledCalls = calls.length;
    await accountQuota.refreshCredits();
    expect(calls).toHaveLength(settledCalls);

    nowMs += 61_000;
    await accountQuota.refreshCredits();
    expect(calls.length).toBeGreaterThan(settledCalls);
    const afterCooldown = calls.length;

    await writeCredentials("synthetic.jwt.rotated");
    await accountQuota.refreshCredits();
    expect(calls.length).toBeGreaterThan(afterCooldown);
    expect(calls.at(-1)?.authorization).toBeDefined();
  });

  it("does not let a forced inspection reuse an in-flight cooldown read", async () => {
    const accountQuota = quota();
    await accountQuota.inspectAccounts();
    const settledCalls = calls.length;
    // refreshCredits is still in its identity/cooldown phase when the forced
    // inspection arrives in the same tick; the forced call must query afresh.
    const refreshing = accountQuota.refreshCredits();
    const forced = accountQuota.inspectAccounts();
    const accounts = await forced;
    await refreshing;
    expect(calls.length).toBeGreaterThan(settledCalls);
    expect(accounts.map((account) => account.plan)).toEqual(["pro", "ZCODE GLOBAL BUILD"]);
  });

  it("discards a result whose account changed while the request was in flight", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gatedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        authorization: new Headers(init?.headers).get("authorization") ?? undefined,
        deviceMid: new Headers(init?.headers).get("x-device-mid") ?? undefined,
      });
      if (url.includes("/billing/balance")) {
        await gate;
        return new Response(JSON.stringify(startPayload), { status: 200 });
      }
      if (url.includes("/api/monitor/usage/quota/limit"))
        return new Response(JSON.stringify(codingPayload), { status: 200 });
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    const accountQuota = new ZcodeAccountQuota({
      environment,
      fetch: gatedFetch,
      now: () => nowMs,
      resolveInstallation: async () => installation,
    });
    const pending = accountQuota.inspectAccounts();
    await vi.waitFor(() =>
      expect(calls.some((call) => call.url.includes("/billing/balance"))).toBe(true),
    );
    await writeCredentials("synthetic.jwt.other-account");
    release();
    expect(await pending).toEqual([]);
    expect(accountQuota.credits()).toBeNull();
  });

  it("never exchanges a project token through the adapter when credential refresh is disallowed", async () => {
    await writeProjectCredentials();
    // ProjectToken resolves through the global fetch; route it to the same stub.
    vi.spyOn(globalThis, "fetch").mockImplementation(quotaFetch);
    const adapter = new ZcodeAdapter({
      environment,
      fetch: quotaFetch,
      resolveInstallation: async () => installation,
    });
    try {
      const readOnly = await adapter.inspectAccounts({ allowCredentialRefresh: false });
      expect(readOnly.map((account) => account.plan)).toEqual(["ZCODE GLOBAL BUILD"]);
      expect(calls.filter((call) => call.url.includes("/access_tokens"))).toHaveLength(0);
      expect(calls.some((call) => call.url.includes("quota/limit"))).toBe(false);

      const allowed = await adapter.inspectAccounts();
      expect(allowed.map((account) => account.plan)).toEqual(["pro", "ZCODE GLOBAL BUILD"]);
      const tokenPosts = calls.filter((call) => call.url.includes("/access_tokens"));
      expect(tokenPosts).toHaveLength(1);
      expect(tokenPosts[0]?.method).toBe("POST");
      expect(calls.find((call) => call.url.includes("quota/limit"))?.authorization).toBe(
        PROJECT_TOKEN,
      );
    } finally {
      await adapter.close();
    }
  });

  it("queries the linked BigModel Coding Plan for a zai_cn login without sending the CN token to the business origin", async () => {
    await writeZaiCnProjectCredentials();
    // ProjectToken resolves through the global fetch; route it to the same stub.
    vi.spyOn(globalThis, "fetch").mockImplementation(quotaFetch);
    const adapter = new ZcodeAdapter({
      environment,
      fetch: quotaFetch,
      resolveInstallation: async () => installation,
    });
    try {
      const readOnly = await adapter.inspectAccounts({ allowCredentialRefresh: false });
      expect(readOnly.map((account) => account.plan)).toEqual(["ZCODE GLOBAL BUILD"]);
      expect(readOnly[0]?.label).toBe("BigModel");
      expect(calls.filter((call) => call.url.includes("/access_tokens"))).toHaveLength(0);
      expect(calls.some((call) => call.url.includes("quota/limit"))).toBe(false);

      const allowed = await adapter.inspectAccounts();
      expect(allowed.map((account) => account.plan)).toEqual(["pro", "ZCODE GLOBAL BUILD"]);
      expect(allowed[0]?.label).toBe("BigModel");
      const tokenPosts = calls.filter((call) => call.url.includes("/access_tokens"));
      expect(tokenPosts).toHaveLength(1);
      expect(tokenPosts[0]?.url).toContain(
        "https://bigmodel.cn/api/biz/v1/organization/org-bm/projects/project-bm/api_keys/key-bm/access_tokens",
      );
      expect(tokenPosts[0]?.authorization).toBe("Bearer synthetic-linked-bigmodel-token");
      const quotaCall = calls.find((call) => call.url.includes("quota/limit"));
      expect(quotaCall?.url).toContain("https://bigmodel.cn/api/monitor/usage/quota/limit");
      expect(quotaCall?.authorization).toBe(PROJECT_TOKEN);
      expect(calls.some((call) => call.authorization?.includes("synthetic-cn-token"))).toBe(false);

      // A different CN user no longer matches the linked BigModel account, so
      // the cached Coding Plan quota must be dropped rather than shown.
      await writeZaiCnProjectCredentials("cn-user-2");
      calls = [];
      const afterSwitch = await adapter.inspectAccounts();
      expect(afterSwitch.map((account) => account.plan)).toEqual(["ZCODE GLOBAL BUILD"]);
      expect(adapter.credits()?.periodType).toBe("unknown");
      expect(calls.some((call) => call.url.includes("quota/limit"))).toBe(false);
      expect(calls.filter((call) => call.url.includes("/access_tokens"))).toHaveLength(0);
    } finally {
      await adapter.close();
    }
  });

  it("keeps a read-only inspection out of an in-flight token exchange", async () => {
    await writeProjectCredentials();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const gatedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        authorization: new Headers(init?.headers).get("authorization") ?? undefined,
        deviceMid: new Headers(init?.headers).get("x-device-mid") ?? undefined,
      });
      if (url.includes("/access_tokens")) {
        await gate;
        return new Response(
          JSON.stringify({
            code: 200,
            success: true,
            data: {
              accessToken: PROJECT_TOKEN,
              tokenType: "Bearer",
              expiresIn: 3600,
              expiresAt: Date.now() / 1000 + 3600,
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/monitor/usage/quota/limit"))
        return new Response(JSON.stringify(codingPayload), { status: 200 });
      if (url.includes("/billing/balance"))
        return new Response(JSON.stringify(startPayload), { status: 200 });
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(gatedFetch);
    const accountQuota = new ZcodeAccountQuota({
      environment,
      fetch: gatedFetch,
      now: () => nowMs,
      resolveInstallation: async () => installation,
    });
    const allowed = accountQuota.inspectAccounts();
    await vi.waitFor(() =>
      expect(calls.some((call) => call.url.includes("/access_tokens"))).toBe(true),
    );
    const readOnlyAccounts = await accountQuota.inspectAccounts({
      allowCredentialRefresh: false,
    });
    expect(readOnlyAccounts.map((account) => account.plan)).toEqual(["ZCODE GLOBAL BUILD"]);
    release();
    expect((await allowed).map((account) => account.plan)).toEqual(["pro", "ZCODE GLOBAL BUILD"]);
    expect(calls.filter((call) => call.url.includes("/access_tokens"))).toHaveLength(1);
  });

  it("does not let a cold read-only inspection cool down an allowed credits refresh", async () => {
    await writeProjectCredentials();
    // ProjectToken resolves through the global fetch; route it to the same stub.
    vi.spyOn(globalThis, "fetch").mockImplementation(quotaFetch);
    const accountQuota = quota();
    const readOnly = await accountQuota.inspectAccounts({ allowCredentialRefresh: false });
    expect(readOnly.map((account) => account.plan)).toEqual(["ZCODE GLOBAL BUILD"]);
    expect(calls.filter((call) => call.url.includes("/access_tokens"))).toHaveLength(0);

    const credits = await accountQuota.refreshCredits();
    expect(credits).toEqual(
      expect.objectContaining({ periodType: "five_hour", usedPercent: 12.5 }),
    );
    expect(calls.filter((call) => call.url.includes("/access_tokens"))).toHaveLength(1);
    expect(calls.find((call) => call.url.includes("quota/limit"))?.authorization).toBe(
      PROJECT_TOKEN,
    );
    expect(accountQuota.credits()).toEqual(credits);
  });

  it("updates the fetched Start Plan window on a read-only inspection while retaining the unqueried Coding Plan", async () => {
    await writeProjectCredentials();
    let startUsed = 30_000_000;
    const mutableFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        authorization: new Headers(init?.headers).get("authorization") ?? undefined,
        deviceMid: new Headers(init?.headers).get("x-device-mid") ?? undefined,
      });
      if (url.includes("/api/v1/zcode-plan/billing/balance")) {
        const [primary, ...rest] = startPayload.data.balances;
        return new Response(
          JSON.stringify({
            ...startPayload,
            data: {
              ...startPayload.data,
              balances: [
                {
                  ...primary,
                  used_units: startUsed,
                  remaining_units: 300_000_000 - startUsed,
                },
                ...rest,
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/monitor/usage/quota/limit"))
        return new Response(JSON.stringify(codingPayload), { status: 200 });
      if (url.includes("/access_tokens"))
        return new Response(
          JSON.stringify({
            code: 200,
            success: true,
            data: {
              accessToken: PROJECT_TOKEN,
              tokenType: "Bearer",
              expiresIn: 3600,
              expiresAt: Date.now() / 1000 + 3600,
            },
          }),
          { status: 200 },
        );
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(mutableFetch);
    const accountQuota = new ZcodeAccountQuota({
      environment,
      fetch: mutableFetch,
      now: () => nowMs,
      resolveInstallation: async () => installation,
    });
    const readOnly = () => accountQuota.inspectAccounts({ allowCredentialRefresh: false });

    expect((await readOnly()).map((account) => account.plan)).toEqual(["ZCODE GLOBAL BUILD"]);
    expect(accountQuota.credits()?.usedPercent).toBeCloseTo(10);

    startUsed = 270_000_000;
    expect((await readOnly())[0]?.credits?.usedPercent).toBeCloseTo(90);
    // The fetched Start Plan window replaces the cached one instead of freezing it.
    expect(accountQuota.credits()?.usedPercent).toBeCloseTo(90);

    const allowedCredits = await accountQuota.refreshCredits();
    expect(allowedCredits).toEqual(
      expect.objectContaining({ periodType: "five_hour", usedPercent: 12.5 }),
    );

    startUsed = 135_000_000;
    expect((await readOnly())[0]?.credits?.usedPercent).toBeCloseTo(45);
    // The Coding Plan the read-only query could not fetch stays cached.
    expect(accountQuota.credits()).toEqual(allowedCredits);
    expect(calls.filter((call) => call.url.includes("/access_tokens"))).toHaveLength(1);
  });

  it("does not let a delayed read-only Start Plan response overwrite a newer balance", async () => {
    await writeFile(
      path.join(installation.dataRoot, "setting.json"),
      JSON.stringify({ providerFamilyDomain: "bigmodel" }),
    );
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let startCalls = 0;
    const gatedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({
        url,
        method: init?.method ?? "GET",
        authorization: new Headers(init?.headers).get("authorization") ?? undefined,
        deviceMid: new Headers(init?.headers).get("x-device-mid") ?? undefined,
      });
      if (url.includes("/api/v1/zcode-plan/billing/balance")) {
        startCalls += 1;
        const used = startCalls === 1 ? 30_000_000 : 270_000_000;
        if (startCalls === 1) await gate;
        const [primary, ...rest] = startPayload.data.balances;
        return new Response(
          JSON.stringify({
            ...startPayload,
            data: {
              ...startPayload.data,
              balances: [
                { ...primary, used_units: used, remaining_units: 300_000_000 - used },
                ...rest,
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("/api/monitor/usage/quota/limit"))
        return new Response(JSON.stringify(codingPayload), { status: 200 });
      throw new Error(`unexpected fetch ${url}`);
    }) as typeof fetch;
    const accountQuota = new ZcodeAccountQuota({
      environment,
      fetch: gatedFetch,
      now: () => nowMs,
      resolveInstallation: async () => installation,
    });
    const delayedReadOnly = accountQuota.inspectAccounts({ allowCredentialRefresh: false });
    await vi.waitFor(() => expect(startCalls).toBe(1));
    const fresh = await accountQuota.inspectAccounts();
    expect(fresh[0]?.credits?.usedPercent).toBeCloseTo(90);
    expect(accountQuota.credits()?.usedPercent).toBeCloseTo(90);
    release();
    await delayedReadOnly;
    expect(accountQuota.credits()?.usedPercent).toBeCloseTo(90);
    expect((await accountQuota.refreshCredits())?.usedPercent).toBeCloseTo(90);
  });

  it("drops the cached Coding Plan when the connection is switched away or its credential is gone", async () => {
    const accountQuota = quota();
    await accountQuota.inspectAccounts();
    expect(accountQuota.credits()?.periodType).toBe("five_hour");

    await writeFile(
      path.join(installation.dataRoot, "setting.json"),
      JSON.stringify({ providerFamilyDomain: "bigmodel" }),
    );
    calls = [];
    const afterSwitch = await accountQuota.inspectAccounts({ allowCredentialRefresh: false });
    expect(afterSwitch.map((account) => account.plan)).toEqual(["ZCODE GLOBAL BUILD"]);
    expect(calls.some((call) => call.url.includes("quota/limit"))).toBe(false);
    expect(accountQuota.credits()?.periodType).toBe("unknown");
    expect((await accountQuota.refreshCredits())?.periodType).toBe("unknown");

    await writeFile(
      path.join(installation.dataRoot, "setting.json"),
      JSON.stringify({
        providerFamilyDomain: "zai",
        providerFamilyConnectionSelections: { zai: { kind: "individual-coding-plan" } },
      }),
    );
    expect((await accountQuota.inspectAccounts()).map((account) => account.plan)).toEqual([
      "pro",
      "ZCODE GLOBAL BUILD",
    ]);
    expect(accountQuota.credits()?.periodType).toBe("five_hour");

    await writeFile(
      path.join(installation.dataRoot, "credentials.json"),
      JSON.stringify({
        "oauth:active_provider": encrypt("zai"),
        "oauth:zai:user_info": encrypt(
          JSON.stringify({ id: "user-1", username: "u", displayName: "U" }),
        ),
        zcodejwttoken: encrypt(JWT),
      }),
    );
    calls = [];
    const afterCredentialLoss = await accountQuota.inspectAccounts({
      allowCredentialRefresh: false,
    });
    expect(afterCredentialLoss.map((account) => account.plan)).toEqual(["ZCODE GLOBAL BUILD"]);
    expect(calls.some((call) => call.url.includes("quota/limit"))).toBe(false);
    expect(accountQuota.credits()?.periodType).toBe("unknown");
  });

  it("bounds the project-token exchange and the quota GET by one shared deadline", async () => {
    await writeProjectCredentials();
    const credential = await readCredentials(installation, environment);
    const codingPlan = new PersonalCodingPlanAccount(installation, environment);
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async (_input: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          const { signal } = init ?? {};
          if (!signal) return;
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        }),
    );
    let quotaGets = 0;
    const startedAt = Date.now();
    const snapshot = await codingPlan.quotaSnapshot(CODING_PROVIDER_ID, "zai", credential, {
      fetch: (async () => {
        quotaGets += 1;
        return new Response(JSON.stringify(codingPayload), { status: 200 });
      }) as typeof fetch,
      timeoutMs: 60,
    });
    expect(snapshot).toBeNull();
    expect(quotaGets).toBe(0);
    expect(Date.now() - startedAt).toBeLessThan(5_000);
  });

  it("invalidates a cached project token when the quota endpoint returns 401", async () => {
    await writeProjectCredentials();
    const credential = await readCredentials(installation, environment);
    const codingPlan = new PersonalCodingPlanAccount(installation, environment);
    let tokenCalls = 0;
    let quotaCalls = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/access_tokens")) {
        tokenCalls += 1;
        return new Response(
          JSON.stringify({
            code: 200,
            success: true,
            data: {
              accessToken: `${PROJECT_TOKEN}-${tokenCalls}`,
              tokenType: "Bearer",
              expiresIn: 3600,
              expiresAt: Date.now() / 1000 + 3600,
            },
          }),
          { status: 200 },
        );
      }
      throw new Error(`unexpected global fetch ${url}`);
    });
    const fetchStub = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (!url.includes("/api/monitor/usage/quota/limit"))
        throw new Error(`unexpected quota fetch ${url}`);
      quotaCalls += 1;
      const auth = new Headers(init?.headers).get("authorization");
      if (quotaCalls === 1) {
        expect(auth).toBe(`${PROJECT_TOKEN}-1`);
        return new Response("unauthorized", { status: 401 });
      }
      expect(auth).toBe(`${PROJECT_TOKEN}-2`);
      return new Response(JSON.stringify(codingPayload), { status: 200 });
    }) as typeof fetch;

    expect(
      await codingPlan.quotaSnapshot(CODING_PROVIDER_ID, "zai", credential, { fetch: fetchStub }),
    ).toBeNull();
    expect(tokenCalls).toBe(1);
    const retried = await codingPlan.quotaSnapshot(CODING_PROVIDER_ID, "zai", credential, {
      fetch: fetchStub,
    });
    expect(retried?.plan).toBe("pro");
    expect(tokenCalls).toBe(2);
    expect(quotaCalls).toBe(2);
  });

  it("clears cached credits and ignores pre-reset in-flight responses when auth changes", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let holdFirst = false;
    const gatedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (holdFirst && url.includes("/api/v1/zcode-plan/billing/balance")) {
        holdFirst = false;
        await gate;
      }
      return quotaFetch(input, init);
    }) as typeof fetch;
    const adapter = new ZcodeAdapter({
      environment,
      fetch: gatedFetch,
      resolveInstallation: async () => installation,
      authDependencies: {
        platform: "darwin",
        resolveInstallation: async () => installation,
      },
    });
    try {
      await adapter.inspectAccounts();
      expect(adapter.credits()?.periodType).toBe("five_hour");

      holdFirst = true;
      const pending = adapter.inspectAccounts();
      await vi.waitFor(() => expect(holdFirst).toBe(false));

      await adapter.auth.handle({
        harnessId: "zcode",
        action: "loginStart",
        methodId: "zcode-keychain-retry",
      });
      expect(adapter.credits()).toBeNull();

      release();
      await pending;
      expect(adapter.credits()).toBeNull();
    } finally {
      await adapter.close();
    }
  });
});
