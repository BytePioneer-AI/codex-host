// SPDX-License-Identifier: LGPL-3.0-only

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { harnessAuthStatusSchema } from "@codexhost/shared-contracts";

import {
  GROK_BOT_HARNESS_ID,
  GROK_BOT_LOCAL_DESKTOP_METHOD_ID,
  GROK_BOT_PKCE_METHOD_ID,
  GROK_BOT_SECRET_METHOD_ID,
  GrokBotAuthManager,
  GrokConnectClient,
  GrokConnectError,
  buildGrokConnectHeaders,
  createCursorChecksum,
  sendableDeviceTimeZone,
  toHarnessError,
} from "../src/index.js";
import { MockGrokConnectServer, makeFakeJwt } from "./mock-connect-server.js";

describe("Grok Bot checksum, headers, PKCE auth, secret-form & dual-tenant refresh", () => {
  let server: MockGrokConnectServer;
  let tempDir: string;

  beforeEach(async () => {
    server = new MockGrokConnectServer();
    await server.start();
    tempDir = await mkdtemp(path.join(os.tmpdir(), "grok-bot-auth-test-"));
  });

  afterEach(async () => {
    await server.stop();
    await rm(tempDir, { recursive: true, force: true });
  });

  it("generates deterministic x-cursor-checksum, Sand headers, and non-UTC x-cursor-timezone", async () => {
    const machineId = "11111111-2222-4333-8444-555555555555";
    const checksum = createCursorChecksum(machineId, 1_760_000_000_000);
    expect(checksum.endsWith(machineId)).toBe(true);
    expect(checksum.length).toBe(8 + machineId.length);
    expect(checksum).toBe(createCursorChecksum(machineId, 1_760_000_000_000));

    expect(sendableDeviceTimeZone("America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(sendableDeviceTimeZone("UTC")).toBeUndefined();
    expect(sendableDeviceTimeZone("Not/A_Zone")).toBeUndefined();

    const headers = buildGrokConnectHeaders({
      auth: { accessToken: "tok-123", teamId: "team-9", machineId },
      clientOs: "darwin",
      nowMs: () => 1_760_000_000_000,
    });
    expect(headers["authorization"]).toBe("Bearer tok-123");
    expect(headers["x-cursor-client-type"]).toBe("sand");
    expect(headers["x-cursor-client-version"]).toBe("1.1.0");
    expect(headers["x-sand-box-namespace"]).toBe("prod");
    expect(headers["x-cursor-team-id"]).toBe("team-9");
    expect(headers["x-cursor-checksum"]).toBe(checksum);
    expect(headers["user-agent"]).toContain("Sand/1.1.0");

    server.onUnary = () => ({ body: { dispatched: true } });

    const nonUtcClient = new GrokConnectClient({
      baseUrl: server.baseUrl,
      auth: { accessToken: "tok-123", machineId },
      timeZone: "Asia/Shanghai",
    });
    await nonUtcClient.sendUserMessage({ agentId: "bot-1", messageId: "m1", text: "hi" });
    expect(server.requests.at(-1)?.headers["x-cursor-timezone"]).toBe("Asia/Shanghai");

    const utcClient = new GrokConnectClient({
      baseUrl: server.baseUrl,
      auth: { accessToken: "tok-123", machineId },
      timeZone: "UTC",
    });
    await utcClient.sendUserMessage({ agentId: "bot-1", messageId: "m2", text: "hi" });
    expect(server.requests.at(-1)?.headers["x-cursor-timezone"]).toBeUndefined();
  });

  it("completes PKCE browser-oauth login with 404 backoff polling and persists independent machineId", async () => {
    const jwt = makeFakeJwt({
      email: "pkce@example.com",
      sub: "user_pkce",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    let pollHits = 0;
    server.onHttp = (_req, url) => {
      if (url.pathname === "/auth/poll") {
        pollHits += 1;
        expect(url.searchParams.get("uuid")).toBeTruthy();
        expect(url.searchParams.get("verifier")).toBeTruthy();
        if (pollHits < 3) {
          return { status: 404, body: { error: "pending" } };
        }
        return {
          status: 200,
          body: {
            accessToken: jwt,
            refreshToken: "refresh-pkce-1",
            selectedTeamId: "team-42",
          },
        };
      }
      return undefined;
    };

    const openedUrls: string[] = [];
    const auth = new GrokBotAuthManager({
      authSlotsDir: tempDir,
      desktopAppDataDir: path.join(tempDir, "empty-desktop"),
      apiBaseUrl: server.baseUrl,
      openLocalUrl: async (url) => {
        openedUrls.push(url);
      },
      pollInitialDelayMs: 15,
      pollMaxDelayMs: 30,
      pollMaxAttempts: 20,
    });

    try {
      const started = await auth.handle({
        harnessId: GROK_BOT_HARNESS_ID,
        action: "loginStart",
        methodId: GROK_BOT_PKCE_METHOD_ID,
        addAsNewSlot: true,
      });
      expect(() => harnessAuthStatusSchema.parse(started)).not.toThrow();
      expect(started.methods.map((method) => method.id)).toEqual([
        GROK_BOT_PKCE_METHOD_ID,
        GROK_BOT_LOCAL_DESKTOP_METHOD_ID,
        GROK_BOT_SECRET_METHOD_ID,
      ]);
      for (const method of started.methods) {
        expect(method.localizations?.en?.label).toBeTruthy();
        expect(method.localizations?.en?.description).toBeTruthy();
        expect(method.localizations?.["zh-CN"]?.label).toBeTruthy();
        expect(method.localizations?.["zh-CN"]?.description).toBeTruthy();
        for (const field of method.fields ?? []) {
          expect(field.localizations?.en?.label).toBeTruthy();
          expect(field.localizations?.["zh-CN"]?.label).toBeTruthy();
          expect(field.placeholderLocalizations?.en).toBeTruthy();
          expect(field.placeholderLocalizations?.["zh-CN"]).toBeTruthy();
        }
      }
      expect(started.activeLogin?.primitive).toBe("browser-oauth");
      expect(started.activeLogin?.verificationUri).toContain("redirectTarget=sand");
      expect(started.activeLogin?.instructions).toBe(
        "Approve Grok Bot sign-in in your browser, then return here. Connection will finish automatically.",
      );
      expect(started.activeLogin?.instructionsLocalizations).toEqual({
        en: "Approve Grok Bot sign-in in your browser, then return here. Connection will finish automatically.",
        "zh-CN": "请在浏览器中确认 Grok Bot 授权后返回此页面，连接将自动完成。",
      });
      expect(openedUrls).toEqual([started.activeLogin?.verificationUri]);

      const loginId = started.activeLogin!.loginId;
      let status = started;
      for (let i = 0; i < 40 && !status.authenticated; i += 1) {
        await new Promise((r) => setTimeout(r, 25));
        status = await auth.handle({
          harnessId: GROK_BOT_HARNESS_ID,
          action: "loginStatus",
          loginId,
        });
      }

      expect(pollHits).toBe(3);
      expect(status.authenticated).toBe(true);
      expect(status.accounts).toHaveLength(1);
      expect(status.accounts[0]?.email).toBe("pkce@example.com");

      const cred = await auth.readActiveCredential();
      expect(cred?.tokens.accessToken).toBe(jwt);
      expect(cred?.tokens.selectedTeamId).toBe("team-42");
      expect(cred?.machineId).toMatch(/^[0-9a-f-]{36}$/u);
    } finally {
      await auth.dispose();
    }
  });

  it("distinguishes an unreachable API key exchange from a rejected credential", async () => {
    const auth = new GrokBotAuthManager({
      fetchImpl: async () => {
        throw new TypeError("fetch failed", { cause: new Error("ECONNREFUSED sentinel-input") });
      },
    });
    const login = auth.handle({
      harnessId: GROK_BOT_HARNESS_ID,
      action: "loginStart",
      methodId: GROK_BOT_SECRET_METHOD_ID,
      secrets: { credential: "sentinel-input" },
    });
    await expect(login).rejects.toThrow(/ECONNREFUSED.*Network Proxy/u);
    await expect(login).rejects.not.toThrow(/sentinel/u);
    await auth.dispose();
  });

  it.each([407, 401])("distinguishes HTTP %i during API key exchange", async (status) => {
    const auth = new GrokBotAuthManager({
      apiBaseUrl: "https://api.example",
      fetchImpl: async () => new Response("sentinel-body", { status }),
    });
    try {
      const login = auth.handle({
        harnessId: GROK_BOT_HARNESS_ID,
        action: "loginStart",
        methodId: GROK_BOT_SECRET_METHOD_ID,
        secrets: { credential: "sentinel-input" },
      });
      await expect(login).rejects.toThrow(
        status === 407
          ? /api\.example\/auth\/exchange_user_api_key.*Proxy authentication.*HTTP 407.*Network Proxy/u
          : /Unrecognized Grok Bot credential/u,
      );
      await expect(login).rejects.not.toThrow(/sentinel/u);
    } finally {
      await auth.dispose();
    }
  });

  it("verifies secret-form credentials (JSON, Cookie, API key) before saving and supports slot switching", async () => {
    const jwt1 = makeFakeJwt({
      email: "cookie@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const jwt2 = makeFakeJwt({
      email: "apikey@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const badJwt = makeFakeJwt({
      email: "bad@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    server.onHttp = (_req, url) => {
      if (url.pathname === "/auth/exchange_user_api_key") {
        return {
          status: 200,
          body: { accessToken: jwt2, refreshToken: "refresh-apikey" },
        };
      }
      return undefined;
    };
    server.onUnary = (method, _body, headers) => {
      if (method === "ListGrokBotAgents") {
        if (headers.authorization === `Bearer ${badJwt}`) {
          return { status: 401, body: { code: "unauthenticated", message: "bad token" } };
        }
        return { status: 200, body: { agents: [] } };
      }
      return { status: 200, body: {} };
    };

    const auth = new GrokBotAuthManager({
      authSlotsDir: tempDir,
      desktopAppDataDir: path.join(tempDir, "empty-desktop"),
      apiBaseUrl: server.baseUrl,
    });

    try {
      // Invalid token must fail liveness check and NOT be persisted
      await expect(
        auth.handle({
          harnessId: GROK_BOT_HARNESS_ID,
          action: "loginStart",
          methodId: GROK_BOT_SECRET_METHOD_ID,
          secrets: { credential: JSON.stringify({ accessToken: badJwt }) },
        }),
      ).rejects.toThrow("verification failed");
      const afterFail = await auth.handle({ harnessId: GROK_BOT_HARNESS_ID, action: "status" });
      expect(afterFail.authenticated).toBe(false);
      expect(afterFail.accounts).toHaveLength(0);

      // Slot 1 via WorkosCursorSessionToken cookie
      const s1 = await auth.handle({
        harnessId: GROK_BOT_HARNESS_ID,
        action: "loginStart",
        methodId: GROK_BOT_SECRET_METHOD_ID,
        secrets: {
          credential: `Cookie: WorkosCursorSessionToken=user_01ABC%3A%3A${encodeURIComponent(jwt1)}`,
        },
        options: { label: "Personal Cookie" },
        addAsNewSlot: true,
      });
      expect(s1.authenticated).toBe(true);
      expect(s1.accounts).toHaveLength(1);
      const slot1Id = s1.activeAccountId!;
      const cred1 = await auth.readActiveCredential();

      // Slot 2 via API key exchange
      const s2 = await auth.handle({
        harnessId: GROK_BOT_HARNESS_ID,
        action: "loginStart",
        methodId: GROK_BOT_SECRET_METHOD_ID,
        secrets: { credential: "key_live_1234567890" },
        options: { label: "Work Key" },
        addAsNewSlot: true,
      });
      expect(s2.accounts).toHaveLength(2);
      const slot2Id = s2.activeAccountId!;
      expect(slot2Id).not.toBe(slot1Id);
      const cred2 = await auth.readActiveCredential();
      // Independent per-slot machineId
      expect(cred2?.machineId).not.toBe(cred1?.machineId);

      // Switch back to slot 1
      const switched = await auth.handle({
        harnessId: GROK_BOT_HARNESS_ID,
        action: "switchAccount",
        accountId: slot1Id,
      });
      expect(switched.activeAccountId).toBe(slot1Id);
      expect((await auth.readActiveCredential())?.tokens.accessToken).toBe(jwt1);
    } finally {
      await auth.dispose();
    }
  });

  it("single-flights dual-tenant refresh (Cursor & xAI) and prevents stale overwrite after slot switch", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const expiringCursorJwt = makeFakeJwt({ email: "cursor@example.com", exp: nowSec + 60 });
    const freshCursorJwt = makeFakeJwt({ email: "cursor@example.com", exp: nowSec + 7200 });
    const expiringXaiJwt = makeFakeJwt({
      email: "xai@example.com",
      client_id: "xai-client-9",
      exp: nowSec + 60,
    });
    const freshXaiJwt = makeFakeJwt({
      email: "xai@example.com",
      client_id: "xai-client-9",
      exp: nowSec + 7200,
    });

    let cursorRefreshHits = 0;
    let xaiRefreshHits = 0;
    let releaseSlowRefresh: (() => void) | undefined;

    server.onUnary = () => ({ body: { agents: [] } });
    server.onHttp = async (_req, url, rawBody) => {
      if (url.pathname === "/oauth/token") {
        cursorRefreshHits += 1;
        await new Promise((r) => setTimeout(r, 30));
        return {
          status: 200,
          body: { access_token: freshCursorJwt, refresh_token: "cursor-refresh-2" },
        };
      }
      if (url.pathname === "/xai/oauth2/token") {
        xaiRefreshHits += 1;
        expect(rawBody).toContain("grant_type=refresh_token");
        expect(rawBody).toContain("client_id=xai-client-9");
        if (releaseSlowRefresh) {
          await new Promise<void>((resolve) => {
            const orig = releaseSlowRefresh!;
            releaseSlowRefresh = () => {
              orig();
              resolve();
            };
          });
        }
        return {
          status: 200,
          body: { access_token: freshXaiJwt, refresh_token: "xai-refresh-2", expires_in: 7200 },
        };
      }
      return undefined;
    };

    const auth = new GrokBotAuthManager({
      authSlotsDir: tempDir,
      desktopAppDataDir: path.join(tempDir, "empty-desktop"),
      apiBaseUrl: server.baseUrl,
    });

    try {
      // Save Cursor slot with <5min expiry
      const cursorStatus = await auth.handle({
        harnessId: GROK_BOT_HARNESS_ID,
        action: "loginStart",
        methodId: GROK_BOT_SECRET_METHOD_ID,
        secrets: {
          credential: JSON.stringify({
            accessToken: expiringCursorJwt,
            refreshToken: "cursor-refresh-1",
          }),
        },
        addAsNewSlot: true,
      });
      const cursorSlotId = cursorStatus.activeAccountId!;

      // Concurrent getValidCredential calls collapse to 1 single /oauth/token call
      const [r1, r2, r3] = await Promise.all([
        auth.getValidCredential(),
        auth.getValidCredential(),
        auth.getValidCredential(),
      ]);
      expect(cursorRefreshHits).toBe(1);
      expect(r1?.tokens.accessToken).toBe(freshCursorJwt);
      expect(r2?.tokens.accessToken).toBe(freshCursorJwt);
      expect(r3?.tokens.accessToken).toBe(freshCursorJwt);

      // Save xAI slot with xaiIssuer
      await auth.handle({
        harnessId: GROK_BOT_HARNESS_ID,
        action: "loginStart",
        methodId: GROK_BOT_SECRET_METHOD_ID,
        secrets: {
          credential: JSON.stringify({
            xaiAccessToken: expiringXaiJwt,
            xaiRefreshToken: "xai-refresh-1",
            xaiIssuer: `${server.baseUrl}/xai`,
          }),
        },
        addAsNewSlot: true,
      });

      // Normal xAI refresh works
      const xaiRefreshed = await auth.getValidCredential();
      expect(xaiRefreshHits).toBe(1);
      expect(xaiRefreshed?.tokens.accessToken).toBe(freshXaiJwt);

      // Now test credentialRevision protection: start a slow refresh on xAI slot, switch to Cursor slot mid-flight
      let resolvedFlag = false;
      releaseSlowRefresh = () => {
        resolvedFlag = true;
      };
      const slowRefreshPromise = auth.forceRefresh(undefined, auth.credentialRevision);
      await new Promise((r) => setTimeout(r, 20));

      // Switch active slot to Cursor while xAI refresh is still in-flight
      await auth.handle({
        harnessId: GROK_BOT_HARNESS_ID,
        action: "switchAccount",
        accountId: cursorSlotId,
      });
      releaseSlowRefresh();
      const staleResult = await slowRefreshPromise;
      expect(resolvedFlag).toBe(true);
      expect(staleResult).toBeNull();

      // Active slot must still be Cursor with freshCursorJwt, completely untouched by stale xAI refresh
      const activeAfterSwitch = await auth.readActiveCredential();
      expect(activeAfterSwitch?.slotId).toBe(cursorSlotId);
      expect(activeAfterSwitch?.tokens.accessToken).toBe(freshCursorJwt);
    } finally {
      await auth.dispose();
    }
  });

  it("normalizes ConnectRPC errors and redacts secrets from diagnostics", () => {
    const secretJwt = makeFakeJwt({ sub: "secret-user" });
    const authErr = toHarnessError(
      new GrokConnectError(401, `Invalid Bearer ${secretJwt}`),
      "send",
      [secretJwt],
    );
    expect(authErr.code).toBe("authenticationRequired");
    expect(authErr.diagnostic).not.toContain(secretJwt);

    const rateErr = toHarnessError(
      new GrokConnectError(429, "too many requests", "resource_exhausted", 5000),
    );
    expect(rateErr.code).toBe("rateLimited");
    expect(rateErr.retryable).toBe(true);
    expect(rateErr.resetsAt).toBeTruthy();

    const staleErr = toHarnessError(
      new GrokConnectError(403, "Invalid x-cursor-checksum or client version outdated"),
    );
    expect(staleErr.code).toBe("protocolError");
    expect(staleErr.retryable).toBe(false);
  });
});
