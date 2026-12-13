import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectStartPlanBalance } from "../src/account.js";
import { ZcodeAccountQuota } from "../src/account-quota.js";
import type { ZcodeInstallation } from "../src/installation.js";
import { projectPersonalCodingPlanQuota } from "../src/personal-coding-plan.js";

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
    authorization: string | undefined;
    deviceMid: string | undefined;
  }>;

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

  const quota = () =>
    new ZcodeAccountQuota({
      environment,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        calls.push({
          url,
          authorization: headers.get("authorization") ?? undefined,
          deviceMid: headers.get("x-device-mid") ?? undefined,
        });
        if (url.includes("/api/v1/zcode-plan/billing/balance"))
          return new Response(JSON.stringify(startPayload), { status: 200 });
        if (url.includes("/api/monitor/usage/quota/limit"))
          return new Response(JSON.stringify(codingPayload), { status: 200 });
        throw new Error(`unexpected fetch ${url}`);
      }) as typeof fetch,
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
    expect(accountQuota.credits()).toEqual(accounts[0]?.credits);
    const codingCall = calls.find((call) => call.url.includes("/api/monitor/usage/quota/limit"));
    expect(codingCall?.url).toContain("https://api.z.ai/api/monitor/usage/quota/limit");
    expect(codingCall?.authorization).toBe(CODING_KEY);
    const startCall = calls.find((call) => call.url.includes("/billing/balance"));
    expect(startCall?.authorization).toBe(`Bearer ${JWT}`);
    expect(startCall?.deviceMid).toBe(DEVICE_MID);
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
});
