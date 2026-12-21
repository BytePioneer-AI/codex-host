import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { unifiedFixture as createQuotaFixture } from "./unified-quota-fixture.js";
import { GrokAdapter } from "../src/grok-adapter.js";

import {
  fetchGrokAccount,
  fetchGrokCredits,
  GROK_CREDITS_ENDPOINT,
  GROK_SETTINGS_ENDPOINT,
  parseGrokCreditsResponse,
  type UnifiedQuotaCache,
} from "../src/grok-credits.js";

// Shape returned by native x.ai/billing for a zero-usage SuperGrok account.
const zeroUsageConfig = {
  currentPeriod: {
    type: "USAGE_PERIOD_TYPE_WEEKLY",
    start: "2026-09-01T00:00:00Z",
    end: "2026-09-08T00:00:00Z",
  },
  onDemandCap: { val: 0 },
  onDemandUsed: { val: 0 },
  isUnifiedBillingUser: true,
  prepaidBalance: { val: 0 },
  billingPeriodStart: "2026-09-01T00:00:00Z",
  billingPeriodEnd: "2026-09-08T00:00:00Z",
};

describe("Grok account discovery", () => {
  const now = new Date("2026-09-01T00:00:00.000Z");
  const auth = {
    "https://auth.x.ai::cli": {
      key: "native-oauth",
      email: "user@example.com",
      user_id: "native-user",
      expires_at: "2026-09-02T00:00:00Z",
    },
  };
  const fixture = () => ({
    environment: {},
    now,
    readAuthFile: vi.fn(async () => JSON.stringify(auth)),
    fetch: vi.fn<(url: string, init: RequestInit) => Promise<Response>>(
      async () =>
        new Response(
          JSON.stringify({ config: { creditUsagePercent: 0, currentPeriod: { type: "WEEKLY" } } }),
        ),
    ),
  });

  async function unifiedFixture(home: string, source: string) {
    return { ...(await createQuotaFixture(home, source)), now };
  }

  it("stops a usage descendant holding stdout after its wrapper exits", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "grok orphan "));
    const controller = new AbortController();
    try {
      const fixture = await unifiedFixture(
        home,
        `
        const child = require("node:child_process").spawn(process.execPath, ["-e",
          'setTimeout(() => process.exit(1), 10000)'], { stdio: "inherit", detached: process.platform === "win32", windowsHide: true });
        const fs = require("node:fs"), path = require("node:path");
        const file = path.join(process.env.GROK_HOME, "pid");
        fs.writeFileSync(file, String(child.pid));
        const gate = setInterval(() => {
          if (fs.existsSync(file + ".release")) clearInterval(gate);
        }, 10);
        setTimeout(() => process.exit(1), 10000).unref();
        child.unref();
      `,
      );
      const result = fetchGrokAccount({ ...fixture, signal: controller.signal });
      const pid = await vi.waitFor(
        async () => {
          const value = Number(await readFile(path.join(home, "pid"), "utf8"));
          expect(value).toBeGreaterThan(0);
          return value;
        },
        { timeout: 3000 },
      );
      expect(() => process.kill(pid, 0)).not.toThrow();
      await writeFile(path.join(home, "pid.release"), "");
      await new Promise((resolve) => setTimeout(resolve, 250));
      controller.abort();
      expect(await result).toBeNull();
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 4000 });
    } finally {
      controller.abort();
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each(["abort", "deadline", "overflow"])(
    "stops the wrapped usage process on %s",
    async (reason) => {
      const home = await mkdtemp(path.join(os.tmpdir(), "grok cleanup "));
      const controller = new AbortController();
      try {
        const options = await unifiedFixture(
          home,
          `
          process.on("SIGTERM", () => {});
          const pidFile = require("node:path").join(process.env.GROK_HOME, "pid");
          require("node:fs").writeFileSync(pidFile, String(process.pid));
          if (process.env.OVERFLOW) process.stdout.write("x".repeat(65537));
          setTimeout(() => process.exit(1), 10000);
      `,
        );
        if (reason === "deadline") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const result = fetchGrokAccount({
          ...options,
          signal: controller.signal,
          environment: {
            ...options.environment,
            ...(reason === "overflow" ? { OVERFLOW: "1" } : {}),
          },
        });
        const pid = await vi.waitFor(async () => {
          const value = Number(await readFile(path.join(home, "pid"), "utf8"));
          expect(value).toBeGreaterThan(0);
          return value;
        });
        if (reason === "abort") controller.abort();
        if (reason === "deadline") {
          // Leave time for tree cleanup before the Host stops waiting at 12s.
          await vi.advanceTimersByTimeAsync(9_000);
          expect(await Promise.race([result, Promise.resolve("still pending")])).toBeNull();
          vi.useRealTimers();
        }
        expect(await result).toBeNull();
        // The fixture stays alive for 10s, so natural exit cannot satisfy this assertion.
        await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 4_000 });
      } finally {
        vi.useRealTimers();
        controller.abort();
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it("reads unified plan usage via the selected Grok CLI without sending its token to xAI", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "grok usage "));
    try {
      const input = fixture();
      const resetsAt = zeroUsageConfig.currentPeriod.end;
      const { command } = await unifiedFixture(
        home,
        `
        if (process.argv.slice(2).join(" ") !== "usage --json" || process.env.CODEXHOST_RUNTIME_TOKEN) process.exit(1);
        console.log(process.env.FIXTURE_USAGE);
      `,
      );
      const options = {
        command,
        environment: {
          GROK_HOME: home,
          CODEXHOST_RUNTIME_TOKEN: "fixture-runtime",
          FIXTURE_USAGE: JSON.stringify({
            status: "ok",
            period: "weekly",
            usedPercent: 12.5027,
            resetsAt,
            plan: " Premium ",
            partialFailure: null,
            payAsYouGo: { usedCents: 999 },
          }),
        },
        now,
        fetch: input.fetch,
      };
      const credits = { periodType: "weekly", usedPercent: 12.5027, resetsAt };
      expect(await fetchGrokAccount(options)).toEqual({ credits, plan: "Premium" });
      expect(await fetchGrokCredits(options)).toEqual({ ...credits, fetchedAt: now.toISOString() });
      expect(await fetchGrokAccount({ ...options, allowCredentialRefresh: false })).toBeNull();
      const leapDay = "2028-02-29T16:23:00.123+05:30";
      options.environment.FIXTURE_USAGE = JSON.stringify({
        status: "ok",
        period: "monthly",
        usedPercent: 0,
        resetsAt: leapDay,
      });
      expect((await fetchGrokAccount(options))?.credits?.resetsAt).toBe(leapDay);
      for (const invalid of [
        { resetsAt: "2028-02-30T00:00:00Z" },
        { resetsAt: "2028-02-29 12:00:00Z" },
        { partialFailure: "unavailable" },
        { usedPercent: -1 },
        { usedPercent: "0" },
        { resetsAt: "2026-08-01T00:00:00Z" },
        { resetsAt: "invalid" },
        { period: "unknown" },
      ]) {
        options.environment.FIXTURE_USAGE = JSON.stringify({
          status: "ok",
          period: "weekly",
          usedPercent: 0,
          resetsAt,
          ...invalid,
        });
        expect(await fetchGrokAccount(options)).toBeNull();
      }

      expect(input.fetch).not.toHaveBeenCalled();
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each([
    { resetsAt: "2026-09-01T00:06:00Z", expiresAfter: 6 },
    { resetsAt: "2026-09-08T00:00:00Z", expiresAfter: 12 },
  ])(
    "reuses quota for the same login on silent reads for at most $expiresAfter minutes",
    async ({ resetsAt, expiresAfter }) => {
      const home = await mkdtemp(path.join(os.tmpdir(), "grok silent "));
      try {
        const fixture = await unifiedFixture(
          home,
          `
        require("node:fs").appendFileSync(require("node:path").join(process.env.GROK_HOME, "runs"), "1");
        console.log(JSON.stringify({ status:"ok", period:"weekly", usedPercent:21,
          plan:"Premium", resetsAt:"${resetsAt}" }));
      `,
        );
        const options = { ...fixture, unifiedCache: {} };
        const silent = { ...options, allowCredentialRefresh: false };
        expect(await fetchGrokAccount(silent)).toBeNull();
        const fresh = await fetchGrokAccount(options);
        expect(fresh?.credits?.usedPercent).toBe(21);
        expect(
          await fetchGrokAccount({ ...silent, now: new Date(now.getTime() + 30_000) }),
        ).toEqual(fresh);
        expect(
          await fetchGrokAccount({
            ...silent,
            now: new Date(now.getTime() + expiresAfter * 60_000),
          }),
        ).toBeNull();
        const file = path.join(home, "auth.json");
        await writeFile(
          file,
          (await readFile(file, "utf8")).replace("fixture-only", "other-login"),
        );
        expect(await fetchGrokAccount(silent)).toBeNull();
        expect(await readFile(path.join(home, "runs"), "utf8")).toBe("1");
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it("rejects in-flight and cached quota when the native CLI changes login", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "grok switch "));
    const file = path.join(home, "auth.json");
    const fixture = await unifiedFixture(
      home,
      `
      const fs = require("node:fs"), path = require("node:path");
      const dir = process.env.GROK_HOME;
      if (fs.existsSync(path.join(dir, "switch"))) {
        fs.writeFileSync(path.join(dir, "auth.json"), "{}");
      }
      console.log(JSON.stringify({ status: "ok", period: "weekly", usedPercent: 21,
        resetsAt: "2099-09-08T00:00:00Z" }));
    `,
    );
    const adapter = new GrokAdapter({ command: fixture.command, environment: fixture.environment });
    try {
      const original = await readFile(file);
      expect((await adapter.refreshCredits())?.usedPercent).toBe(21);
      const version = adapter.accountCacheVersion();
      expect(version).not.toBeNull();
      await writeFile(path.join(home, "switch"), "1");
      expect(await adapter.inspectAccount()).toBeNull();
      expect(adapter.accountCacheVersion()).not.toBe(version);
      expect(adapter.credits()).toBeNull();
      await writeFile(file, original);
      expect(await adapter.refreshCredits()).toBeNull();
      expect(adapter.credits()).toBeNull();
    } finally {
      await adapter.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("shares successful and failed refreshes between account and Composer reads", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "grok shared "));
    const file = path.join(home, "usage");
    const fixture = await unifiedFixture(
      home,
      `
      const fs = require("node:fs"), path = require("node:path");
      const file = path.join(process.env.GROK_HOME, "usage");
      fs.appendFileSync(file + ".runs", "1");
      console.log(fs.readFileSync(file, "utf8"));
    `,
    );
    const adapter = new GrokAdapter({ command: fixture.command, environment: fixture.environment });
    const silent = () => adapter.inspectAccount({ allowCredentialRefresh: false });
    const valid = JSON.stringify({
      status: "ok",
      usedPercent: 21,
      period: "weekly",
      plan: "Premium",
      resetsAt: "2099-09-08T00:00:00Z",
    });
    try {
      await writeFile(file, valid);
      expect((await adapter.refreshCredits())?.usedPercent).toBe(21);
      expect(await silent()).toMatchObject({ plan: "Premium", credits: { usedPercent: 21 } });
      await writeFile(file, "invalid");
      expect(await adapter.inspectAccount()).toBeNull();
      expect(adapter.credits()).toBeNull();
      await writeFile(file, valid);
      expect((await adapter.inspectAccount())?.credits?.usedPercent).toBe(21);
      expect(adapter.credits()?.usedPercent).toBe(21);
      await writeFile(file, "invalid");
      expect(await adapter.refreshCredits()).toBeNull();
      expect(await silent()).toBeNull();
      expect(await readFile(file + ".runs", "utf8")).toBe("1111");
    } finally {
      await adapter.close();
      await rm(home, { recursive: true, force: true });
    }
  });

  it("shares a running usage command across account and Composer reads for one login", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "grok shared command "));
    try {
      const fixture = await unifiedFixture(
        home,
        `
        const fs = require("node:fs"), path = require("node:path");
        fs.appendFileSync(path.join(process.env.GROK_HOME, "runs"), "1");
        setTimeout(() => console.log(JSON.stringify({ status: "ok", period: "weekly",
          usedPercent: 21, resetsAt: "2099-09-08T00:00:00Z" })), 300);
      `,
      );
      const options = { ...fixture, unifiedCache: {} };
      const account = fetchGrokAccount(options);
      const runs = path.join(home, "runs");
      await vi.waitFor(async () => expect(await readFile(runs, "utf8")).toBe("1"));
      const credits = fetchGrokCredits(options);
      expect((await account)?.credits?.usedPercent).toBe(21);
      expect((await credits)?.usedPercent).toBe(21);
      expect(await readFile(runs, "utf8")).toBe("1");
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it.each(["pending", "completed", "failed", "switched"])(
    "uses only the latest same-login quota when a later Composer refresh is %s",
    async (state) => {
      const home = await mkdtemp(path.join(os.tmpdir(), "grok overlap "));
      try {
        const fixture = await unifiedFixture(home, "console.log(process.env.USAGE);");
        const options = { ...fixture, unifiedCache: {} };
        const environment = (usedPercent: number) => ({
          ...fixture.environment,
          USAGE: JSON.stringify({
            status: "ok",
            period: "weekly",
            usedPercent,
            resetsAt: zeroUsageConfig.currentPeriod.end,
            plan: "Premium",
          }),
        });
        let composer: ReturnType<typeof fetchGrokCredits> | undefined;
        let reads = 0;
        const account = await fetchGrokAccount({
          ...options,
          environment: environment(21),
          async readAuthFile(file) {
            const raw = await readFile(file, "utf8");
            // Start Composer after the first CLI succeeds, before its login check returns.
            if (++reads === 2) {
              composer = fetchGrokCredits({
                ...options,
                environment: environment(state === "failed" ? -1 : 42),
              });
              if (state !== "pending") await composer;
              if (state === "switched") await writeFile(file, raw.replace("fixture-only", "other"));
            }
            return raw;
          },
        });
        expect((await composer)?.usedPercent).toBe(state === "failed" ? undefined : 42);
        if (state === "failed" || state === "switched") expect(account).toBeNull();
        else expect(account).toMatchObject({ plan: "Premium", credits: { usedPercent: 42 } });
        expect(await fetchGrokAccount({ ...options, allowCredentialRefresh: false })).toEqual(
          account,
        );
      } finally {
        await rm(home, { recursive: true, force: true });
      }
    },
  );

  it("does not resurrect a previous quota after a failed active refresh", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "grok refresh "));
    try {
      const fixture = await unifiedFixture(home, "console.log(process.env.USAGE);");
      const options = {
        ...fixture,
        unifiedCache: {},
        environment: { ...fixture.environment, USAGE: "" },
      };
      const silent = { ...options, allowCredentialRefresh: false };
      for (const error of ['{"status":"error"}', "invalid JSON"]) {
        options.environment.USAGE = JSON.stringify({
          status: "ok",
          period: "weekly",
          usedPercent: 21,
          resetsAt: "2026-09-08T00:00:00Z",
        });
        expect((await fetchGrokAccount(options))?.credits?.usedPercent).toBe(21);
        options.environment.USAGE = error;
        expect(await fetchGrokAccount(options)).toBeNull();
        expect(await fetchGrokAccount(silent)).toBeNull();
      }
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it("keeps legacy credits through transient auth read and parse failures", async () => {
    const input = { ...fixture(), unifiedCache: {} as UnifiedQuotaCache };
    await fetchGrokCredits(input);
    const previous = input.unifiedCache.entry?.snapshot;
    expect(previous?.usedPercent).toBe(0);
    input.readAuthFile.mockRejectedValueOnce(new Error("busy")).mockResolvedValueOnce("{");
    for (let i = 0; i < 2; i++) {
      expect(await fetchGrokCredits(input)).toBeNull();
      expect(input.unifiedCache.entry?.snapshot).toBe(previous);
    }
    input.readAuthFile.mockResolvedValueOnce("{}");
    await fetchGrokCredits(input);
    expect(input.unifiedCache.entry).toBeUndefined();
  });

  it("returns only public identity and real quota, including zero usage", async () => {
    const input = fixture();
    expect(await fetchGrokAccount(input)).toEqual({
      email: "user@example.com",
      label: "native-user",
      credits: { usedPercent: 0, periodType: "weekly" },
    });
    expect(input.fetch.mock.calls.map(([url]) => url)).toEqual([
      GROK_CREDITS_ENDPOINT,
      GROK_SETTINGS_ENDPOINT,
    ]);
  });

  it("shows the native subscription name next to the quota", async () => {
    const input = fixture();
    const billing = input.fetch.getMockImplementation() ?? (async () => Response.error());
    input.fetch.mockImplementation(async (url: string, init: RequestInit) =>
      url === GROK_SETTINGS_ENDPOINT
        ? new Response(JSON.stringify({ subscription_tier_display: " X Premium " }))
        : billing(url, init),
    );
    expect(await fetchGrokAccount(input)).toMatchObject({
      plan: "X Premium",
      credits: { usedPercent: 0, periodType: "weekly" },
    });
    // Composer polling reads only the quota.
    input.fetch.mockClear();
    expect(await fetchGrokCredits(input)).not.toBeNull();
    expect(input.fetch.mock.calls.map(([url]) => url)).toEqual([GROK_CREDITS_ENDPOINT]);
  });

  it.each([
    ["an HTTP error", async () => new Response("{}", { status: 401 })],
    ["a network error", async () => Promise.reject(new Error("offline"))],
    ["invalid JSON", async () => new Response("not json")],
    ["a missing name", async () => new Response(JSON.stringify({ tier: 2 }))],
    [
      "a control character",
      async () => new Response(JSON.stringify({ subscription_tier_display: "X\u0000" })),
    ],
    [
      "a request slower than the plan limit",
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) =>
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    ],
  ])("keeps the account and quota without a plan on %s", async (_label, settings) => {
    const input = fixture();
    const billing = input.fetch.getMockImplementation() ?? (async () => Response.error());
    input.fetch.mockImplementation((url: string, init: RequestInit) =>
      url === GROK_SETTINGS_ENDPOINT ? settings(url, init) : billing(url, init),
    );
    const account = await fetchGrokAccount({ ...input, planTimeoutMs: 20 });
    expect(account).toEqual({
      email: "user@example.com",
      label: "native-user",
      credits: { usedPercent: 0, periodType: "weekly" },
    });
  });

  it("keeps a native zero-usage account when billing omits the percentage", async () => {
    const input = fixture();
    input.fetch.mockImplementation(
      async () => new Response(JSON.stringify({ config: zeroUsageConfig })),
    );
    expect(await fetchGrokAccount(input)).toEqual({
      email: "user@example.com",
      label: "native-user",
      credits: {
        usedPercent: 0,
        periodType: "weekly",
        resetsAt: zeroUsageConfig.currentPeriod.end,
      },
    });
    expect(await fetchGrokCredits(input)).toEqual({
      usedPercent: 0,
      periodType: "weekly",
      resetsAt: zeroUsageConfig.currentPeriod.end,
      fetchedAt: now.toISOString(),
    });
  });

  it.each([401, 500])("does not turn HTTP %s into zero usage", async (status) => {
    const input = fixture();
    input.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ config: zeroUsageConfig }), { status }),
    );
    expect(await fetchGrokAccount(input)).toBeNull();
  });

  it("does not turn network errors or invalid JSON into zero usage", async () => {
    const input = fixture();
    input.fetch.mockRejectedValueOnce(new Error("network unavailable"));
    expect(await fetchGrokAccount(input)).toBeNull();
    input.fetch.mockResolvedValueOnce(new Response("not json"));
    expect(await fetchGrokAccount(input)).toBeNull();
  });

  it.each(["XAI_API_KEY", "GROK_API_KEY", "GROK_TOKEN"])(
    "does not use saved OAuth credentials in an explicit %s environment",
    async (key) => {
      const input = fixture();
      expect(await fetchGrokAccount({ ...input, environment: { [key]: "api-secret" } })).toBeNull();
      expect(input.readAuthFile).not.toHaveBeenCalled();
      expect(input.fetch).not.toHaveBeenCalled();
    },
  );

  it("does not send other issuers' tokens to xAI, or use expired credentials", async () => {
    const input = fixture();
    input.readAuthFile.mockResolvedValueOnce(
      JSON.stringify({ "https://other.example": { key: "other-secret" } }),
    );
    expect(await fetchGrokAccount(input)).toBeNull();
    expect(input.fetch).not.toHaveBeenCalled();
    expect(await fetchGrokAccount({ ...input, now: new Date("2027-01-01") })).toBeNull();
  });

  it("does not manufacture quota from a reset date, or reuse a result after logout", async () => {
    const input = fixture();
    expect(await fetchGrokAccount(input)).not.toBeNull();
    input.readAuthFile.mockResolvedValueOnce("{}");
    expect(await fetchGrokAccount(input)).toBeNull();
    expect(
      parseGrokCreditsResponse({ config: { billingPeriodEnd: "2026-09-02T00:00:00Z" } }),
    ).toBeNull();
  });
});

describe("Grok credits parsing", () => {
  it("reads the weekly SuperGrok credits payload", () => {
    expect(
      parseGrokCreditsResponse(
        {
          config: {
            currentPeriod: {
              type: "USAGE_PERIOD_TYPE_WEEKLY",
              end: "2026-08-20T03:32:07.498525+00:00",
            },
            creditUsagePercent: 33,
            productUsage: [{ product: "GrokBuild", usagePercent: 32 }],
          },
        },
        "2026-08-15T00:00:00.000Z",
      ),
    ).toEqual({
      usedPercent: 33,
      resetsAt: "2026-08-20T03:32:07.498525+00:00",
      periodType: "weekly",
      productUsage: [
        {
          product: "GrokBuild",
          usagePercent: 32,
          localizations: { en: { label: "Build" }, "zh-CN": { label: "Build" } },
        },
      ],
      fetchedAt: "2026-08-15T00:00:00.000Z",
    });
  });

  it.each([
    ["USAGE_PERIOD_TYPE_WEEKLY", "weekly"],
    ["USAGE_PERIOD_TYPE_MONTHLY", "monthly"],
  ])("uses the native zero default for a valid %s period", (type, periodType) => {
    expect(
      parseGrokCreditsResponse(
        {
          config: {
            ...zeroUsageConfig,
            currentPeriod: { ...zeroUsageConfig.currentPeriod, type },
          },
        },
        "2026-09-01T00:00:00Z",
      ),
    ).toEqual({
      usedPercent: 0,
      periodType,
      resetsAt: zeroUsageConfig.currentPeriod.end,
      fetchedAt: "2026-09-01T00:00:00Z",
    });
  });

  it.each([undefined, 0, 33])(
    "does not substitute on-demand spending for included usage %s",
    (creditUsagePercent) => {
      expect(
        parseGrokCreditsResponse({
          config: {
            ...zeroUsageConfig,
            ...(creditUsagePercent !== undefined ? { creditUsagePercent } : {}),
            onDemandCap: { val: 5000 },
            onDemandUsed: { val: 2500 },
          },
        }),
      ).toMatchObject({ usedPercent: creditUsagePercent ?? 0 });
    },
  );

  it.each([
    { used: { val: 2500 }, expected: 25 },
    { used: { val: 0 }, expected: 0 },
    { used: {}, expected: 0 },
    { used: undefined, expected: 0 },
  ])("falls back to legacy included credit amounts: %j", ({ used, expected }) => {
    expect(
      parseGrokCreditsResponse({
        config: {
          monthlyLimit: { val: 10000 },
          ...(used !== undefined ? { used } : {}),
          onDemandCap: { val: 5000 },
          onDemandUsed: { val: 2500 },
        },
      }),
    ).toMatchObject({ usedPercent: expected });
  });

  it("prefers explicit percentage over legacy included amounts", () => {
    expect(
      parseGrokCreditsResponse({
        config: { creditUsagePercent: 0, monthlyLimit: { val: 10000 }, used: { val: 2500 } },
      }),
    ).toMatchObject({ usedPercent: 0 });
  });

  it.each([null, "0", false, {}, Number.NaN, Number.POSITIVE_INFINITY])(
    "does not default an invalid explicit percentage to zero: %j",
    (creditUsagePercent) => {
      expect(
        parseGrokCreditsResponse({ config: { ...zeroUsageConfig, creditUsagePercent } }),
      ).toBeNull();
    },
  );

  it.each([
    { monthlyLimit: "invalid" },
    { monthlyLimit: { val: "10000" } },
    { used: { val: "0" } },
    { used: { val: -1 } },
    { used: null },
  ])("does not default malformed legacy usage to zero: %j", (legacy) => {
    expect(parseGrokCreditsResponse({ config: { ...zeroUsageConfig, ...legacy } })).toBeNull();
  });

  it.each([
    null,
    {},
    { config: null },
    { config: [] },
    { config: {} },
    { config: { monthlyLimit: { val: 0 } } },
    { config: { billingPeriodEnd: "2026-09-08T00:00:00Z" } },
    { config: { currentPeriod: { type: "WEEKLY" } } },
    { config: { currentPeriod: { type: "WEEKLY", end: "invalid" } } },
    { config: { currentPeriod: { type: "UNKNOWN", end: "2026-09-08T00:00:00Z" } } },
    { config: { onDemandCap: { val: 5000 }, onDemandUsed: { val: 2500 } } },
  ])("rejects absent or unrecognizable quota rather than defaulting to zero: %j", (payload) => {
    expect(parseGrokCreditsResponse(payload)).toBeNull();
  });
});
