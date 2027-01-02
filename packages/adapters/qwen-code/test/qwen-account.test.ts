import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { harnessAccountSnapshotSchema, harnessIdSchema } from "@codexhost/shared-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createHarnessAdapter } from "../src/plugin.js";
import { QWEN_API_KEY_METHOD_ID } from "../src/qwen-auth.js";

const harnessId = harnessIdSchema.parse("qwen-code");
const profileUrl = "https://auth.qwen.ai/api/oauth/userinfo";
const usageUrl = "https://api.qwen.ai/api/v1/usage";
const profile = { email: "demo@example.org", sub: "private-id", member_type: "plus" };
let home: string;
let credentials: string;
let adapter: ReturnType<typeof createHarnessAdapter>;

async function selectAuth(selectedType: string) {
  await writeFile(
    path.join(home, "settings.json"),
    JSON.stringify({ security: { auth: { selectedType } } }),
  );
}

function nativeSession() {
  return {
    revision: "session-a",
    baseUrl: "https://auth.qwen.ai",
    clientId: "qwen-code-cli",
    tokens: {
      token_type: "Bearer",
      access_token: "test-access",
      refresh_token: "test-refresh",
      expiresAt: Date.now() + 3_600_000,
    },
  };
}

function serve(usage: unknown, user: unknown = profile) {
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (
      new Headers(init.headers).get("authorization") !== "Bearer test-access" ||
      (init.method ?? "GET") !== "GET" ||
      init.redirect !== "error"
    ) {
      return new Response(null, { status: 403 });
    }
    if (url === profileUrl) return Response.json(user);
    if (url === usageUrl) return Response.json(usage);
    throw new Error("Unexpected endpoint");
  });
}

beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), "cx-qwen-account-"));
  credentials = path.join(home, "subscription_credentials.json");
  await selectAuth("qwen-subscription");
  await writeFile(credentials, JSON.stringify(nativeSession()));
  adapter = createHarnessAdapter({
    platform: process.platform,
    managedRemoteHost: false,
    environment: { QWEN_HOME: home, QWEN_RUNTIME_DIR: path.join(home, "runtime") },
    authSlotsDir: path.join(home, "slots"),
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  await adapter.close();
  await rm(home, { force: true, recursive: true });
});

describe("Qwen Code account inspection", () => {
  it("invalidates Host cache entries on native login and provider changes without disclosing credentials", async () => {
    const first = adapter.accountCacheVersion();
    expect(first).toBeTruthy();
    expect(first).not.toMatch(/session-a|test-access|test-refresh/u);
    await writeFile(
      credentials,
      JSON.stringify({ ...nativeSession(), revision: "signed-in-again" }),
    );
    const second = adapter.accountCacheVersion();
    expect(second).not.toEqual(first);
    await selectAuth("openai");
    expect(adapter.accountCacheVersion()).not.toEqual(second);
  });

  it("aborts pending subscription reads on close", async () => {
    const started = Promise.withResolvers<AbortSignal>();
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const signal = init.signal!;
      started.resolve(signal);
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    });
    const pending = adapter.inspectAccount();
    const signal = await started.promise;
    await adapter.close();
    expect(signal.aborted).toBe(true);
    expect(await pending).toBeNull();
  });

  it("shares the profile across status and quota reads, then follows a native account switch", async () => {
    const traffic: string[] = [];
    let switched = false;
    vi.stubGlobal("fetch", async (url: string) => {
      traffic.push(url);
      if (url === profileUrl) {
        return Response.json(
          switched ? { ...profile, email: "other@example.org", sub: "other-id" } : profile,
        );
      }
      return Response.json({ remainingPercent: switched ? 10 : 70 });
    });
    const status = () => adapter.auth.handle({ harnessId, action: "status" });
    const [first, account] = await Promise.all([status(), adapter.inspectAccount()]);
    expect(first.accounts[0]?.email).toBe(account?.email);
    expect(account?.credits?.usedPercent).toBe(30);
    expect((await status()).accounts[0]?.email).toBe(profile.email);
    expect(traffic.sort()).toEqual([profileUrl, usageUrl].sort());

    switched = true;
    await writeFile(credentials, JSON.stringify({ ...nativeSession(), revision: "session-b" }));
    const next = await status();
    expect(next.activeAccountId).not.toBe(first.activeAccountId);
    expect(JSON.stringify(next)).not.toMatch(/other-id|private-id|session-b|test-access/u);
    expect(await adapter.inspectAccount()).toMatchObject({
      email: "other@example.org",
      credits: { usedPercent: 90 },
    });
  });

  it("exposes a stable pseudonym when Qwen returns only a subject ID", async () => {
    serve({ remainingPercent: 35 }, { sub: "private-id", email: "" });
    const first = await adapter.inspectAccount();
    expect(first?.label).toMatch(/^Qwen [a-f0-9]{16}$/u);
    expect(JSON.stringify(first)).not.toContain("private-id");
    await writeFile(credentials, JSON.stringify({ ...nativeSession(), revision: "new-login" }));
    expect((await adapter.inspectAccount())?.label).toBe(first?.label);
  });

  it("does not reuse a previous quota when signing into or out of a managed key", async () => {
    serve({ remainingPercent: 63 });
    const account = await adapter.inspectAccount();
    expect(account?.credits?.usedPercent).toBe(37);
    const managed = await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QWEN_API_KEY_METHOD_ID,
      options: { preset: "dashscope" },
      secrets: { apiKey: "fixture-key" },
    });
    expect(managed.accounts[0]?.provider).toBe("DashScope");
    expect(await adapter.inspectAccount({ refresh: true })).toBeNull();
    const restored = await adapter.auth.handle({ harnessId, action: "logout" });
    expect(restored.accounts[0]?.email).toBe(profile.email);
    expect(await adapter.inspectAccount({ refresh: true })).toEqual(account);
  });

  it("projects only the active subscription's weekly quota and public identity", async () => {
    const original = await readFile(credentials, "utf8");
    const resetsAt = "2027-01-07T12:00:00.000Z";
    serve({
      status: "ACTIVE",
      remainingPercent: 73,
      resetAt: Date.parse(resetsAt),
      memberType: "pro",
    });
    const account = await adapter.inspectAccount({ allowCredentialRefresh: false });
    expect(harnessAccountSnapshotSchema.parse(account)).toEqual({
      email: profile.email,
      plan: "Qwen Pro",
      credits: { periodType: "weekly", usedPercent: 27, resetsAt },
    });
    expect(await readFile(credentials, "utf8")).toBe(original);
  });

  it("keeps identity in auth status when no usable quota is reported", async () => {
    serve({ status: "PENDING", resetAt: 1_800_000_000_000 });
    expect(await adapter.inspectAccount()).toBeNull();
    const status = await adapter.auth.handle({ harnessId, action: "status" });
    expect(status.accounts[0]).toMatchObject({
      email: profile.email,
      plan: "Qwen Plus",
      active: true,
      removable: false,
    });
    expect(JSON.stringify(status)).not.toMatch(/private-id|test-access|test-refresh/u);
  });

  it.each([
    [{ remainingPercent: 100 }, 0],
    [{ remainingPercent: 0 }, 100],
    [{ lowCredits: { zeroCredits: true } }, 100],
  ] as const)("handles native limits %o without requiring userinfo", async (usage, usedPercent) => {
    serve({ ...usage, status: "PENDING", resetAt: 1_800_000_000_000, memberType: "lite" }, null);
    expect(await adapter.inspectAccount()).toEqual({
      plan: "Qwen Go",
      credits: { periodType: "weekly", usedPercent },
    });
  });

  it("ignores unusable percentages even when the account is recognized", async () => {
    serve({ remainingPercent: 101 });
    expect(await adapter.inspectAccount()).toBeNull();
  });

  it("does not query a dormant subscription for API keys, a managed slot or a closed adapter", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requests.push(url);
      return Response.json({});
    });
    await selectAuth("openai");
    expect(await adapter.inspectAccount()).toBeNull();
    await adapter.auth.handle({
      harnessId,
      action: "loginStart",
      methodId: QWEN_API_KEY_METHOD_ID,
      options: { preset: "dashscope" },
      secrets: { apiKey: "fixture-key" },
    });
    await selectAuth("qwen-subscription");
    expect(await adapter.inspectAccount()).toBeNull();
    const status = await adapter.auth.handle({ harnessId, action: "status" });
    expect(status.accounts[0]?.provider).toBe("DashScope");
    await adapter.close();
    expect(await adapter.inspectAccount()).toBeNull();
    expect(requests).toEqual([]);
  });

  it("skips foreign or expired credentials and never refreshes them", async () => {
    const requests: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      requests.push(url);
      return Response.json({});
    });
    for (const patch of [
      { baseUrl: "https://untrusted.invalid" },
      { clientId: "other" },
      { tokens: { ...nativeSession().tokens, expiresAt: Date.now() - 1 } },
    ]) {
      const original = JSON.stringify({ ...nativeSession(), ...patch });
      await writeFile(credentials, original);
      expect(await adapter.inspectAccount({ refresh: true })).toBeNull();
      expect(await readFile(credentials, "utf8")).toBe(original);
    }
    expect(requests).toEqual([]);
  });

  it("drops a reply when the native login changes in flight", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === profileUrl) return Response.json(profile);
      await selectAuth("openai");
      return Response.json({ remainingPercent: 20 });
    });
    expect(await adapter.inspectAccount()).toBeNull();
  });
});
