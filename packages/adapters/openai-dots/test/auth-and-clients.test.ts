// SPDX-License-Identifier: LGPL-3.0-only

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  CalpicoClient,
  CelsiusClient,
  CodexReadOnlyAuthProvider,
  OpenAiDotsError,
  clampRoomMessagesLimit,
  createWebSocketProxyAgent,
  isProxyBypassed,
  parseCodexReadOnlyAuth,
  sanitizeDotsDiagnostic,
  toHarnessError,
} from "../src/index.js";
import { MockDotsServer, createMockJwt } from "./mock-dots-server.js";

describe("OpenAI Dots read-only auth, transport, Calpico & Celsius clients", () => {
  const tempDirs: string[] = [];
  const servers: MockDotsServer[] = [];

  afterEach(async () => {
    for (const server of servers.splice(0)) await server.close();
    for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  async function writeAuthFile(content: unknown): Promise<{ dir: string; file: string }> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "codexhost-dots-auth-"));
    tempDirs.push(dir);
    const file = path.join(dir, "auth.json");
    await writeFile(file, typeof content === "string" ? content : JSON.stringify(content), "utf8");
    return { dir, file };
  }

  it("parses valid ChatGPT OAuth auth.json read-only without requiring or mutating refresh_token", async () => {
    const accessToken = createMockJwt({ accountId: "acct-123", email: "user@example.com" });
    const raw = {
      auth_mode: "chatgpt",
      tokens: {
        access_token: accessToken,
        account_id: "acct-123",
      },
    };
    const { dir, file } = await writeAuthFile(raw);
    const beforeBytes = await readFile(file, "utf8");

    const provider = new CodexReadOnlyAuthProvider({ environment: { CODEX_HOME: dir } });
    const cred = await provider.getCredential();

    expect(cred.accessToken).toBe(accessToken);
    expect(cred.accountId).toBe("acct-123");
    expect(cred.email).toBe("user@example.com");
    expect(provider.cacheVersion()).not.toContain(accessToken);
    expect(await readFile(file, "utf8")).toBe(beforeBytes);
  });

  it("classifies OPENAI_API_KEY and expired JWT as authenticationRequired", () => {
    const apiKeyRes = parseCodexReadOnlyAuth({
      auth_mode: "api_key",
      OPENAI_API_KEY: "sk-test-123",
    });
    expect(apiKeyRes.ok).toBe(false);
    if (!apiKeyRes.ok) expect(apiKeyRes.code).toBe("auth_api_key");

    const expiredJwt = createMockJwt({
      accountId: "acct-1",
      expSeconds: Math.floor(Date.now() / 1000) - 60,
    });
    const expiredRes = parseCodexReadOnlyAuth({
      auth_mode: "chatgpt",
      tokens: { access_token: expiredJwt, account_id: "acct-1" },
    });
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) expect(expiredRes.code).toBe("auth_expired");
  });

  it("redacts JWTs and openai-bearer subprotocols in diagnostics", () => {
    const jwt = createMockJwt({ accountId: "acct-1" });
    const sanitized = sanitizeDotsDiagnostic(
      `Handshake failed for openai-bearer.${jwt} Bearer ${jwt} refresh_token=supersecret`,
      [jwt],
    );
    expect(sanitized).not.toContain(jwt);
    expect(sanitized).not.toContain("supersecret");
    expect(sanitized).toContain("[redacted]");
  });

  it("respects HTTPS_PROXY, HTTP_PROXY, NO_PROXY, and loopback bypass", () => {
    expect(isProxyBypassed("127.0.0.1", undefined)).toBe(true);
    expect(isProxyBypassed("chatgpt.com", "chatgpt.com")).toBe(true);
    expect(isProxyBypassed("ws.chatgpt.com", ".chatgpt.com")).toBe(true);
    expect(isProxyBypassed("chatgpt.com", "example.com")).toBe(false);

    const env = { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "internal.local" };
    expect(createWebSocketProxyAgent("wss://ws.chatgpt.com/p6/ws/user/test", env)).toBeDefined();
    expect(createWebSocketProxyAgent("wss://internal.local/", env)).toBeUndefined();
    expect(createWebSocketProxyAgent("wss://127.0.0.1:9000/", env)).toBeUndefined();
  });

  it("clamps room message limit to <= 32 and maps /tbo 403/404 to configurationRequired", async () => {
    expect(clampRoomMessagesLimit(100)).toBe(32);
    expect(clampRoomMessagesLimit(0)).toBe(1);
    expect(clampRoomMessagesLimit(undefined)).toBe(32);

    const token = createMockJwt({ accountId: "acct-1" });
    const { dir } = await writeAuthFile({
      auth_mode: "chatgpt",
      tokens: { access_token: token, account_id: "acct-1" },
    });
    const server = new MockDotsServer({
      validTokens: [token],
      tboStatus: 403,
      roomMessages: { "room-1": [] },
    });
    await server.start();
    servers.push(server);

    const auth = new CodexReadOnlyAuthProvider({ environment: { CODEX_HOME: dir } });
    const client = new CalpicoClient({ auth, baseUrl: server.baseUrl });

    // Clamped limit=100 -> 32 passes server's strict <=32 check without 422.
    const page = await client.listRoomMessages("room-1", { limit: 100 });
    expect(page.items).toEqual([]);
    expect(server.receivedRequests.at(-1)?.url).toContain("limit=32");

    // 403 on /backend-api/tbo -> dots_unavailable -> configurationRequired.
    await expect(client.listDots()).rejects.toMatchObject({
      code: "dots_unavailable",
      status: 403,
    });
    try {
      await client.listDots();
    } catch (error) {
      expect(toHarnessError(error).code).toBe("configurationRequired");
    }
  });

  it("reloads auth.json once on 401 and circuit-breaks immediately if unchanged", async () => {
    const staleToken = createMockJwt({ accountId: "acct-1", sub: "u1" });
    const freshToken = createMockJwt({ accountId: "acct-1", sub: "u2" });
    const { dir, file } = await writeAuthFile({
      auth_mode: "chatgpt",
      tokens: { access_token: staleToken, account_id: "acct-1" },
    });

    const server = new MockDotsServer({ validTokens: [freshToken] });
    await server.start();
    servers.push(server);

    const auth = new CodexReadOnlyAuthProvider({ environment: { CODEX_HOME: dir } });
    const client = new CalpicoClient({ auth, baseUrl: server.baseUrl });

    // Unchanged disk token -> fails immediately after a single reload attempt.
    await expect(client.listDots()).rejects.toMatchObject({ code: "auth_unauthorized" });
    const authAttemptsBefore = server.receivedRequests.length;
    expect(authAttemptsBefore).toBe(1);

    // Simulate official Codex rotating auth.json on disk.
    await writeFile(
      file,
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { access_token: freshToken, account_id: "acct-1" },
      }),
      "utf8",
    );

    // Prime stale cache then trigger 401 -> single reload picks up freshToken and succeeds.
    const reloaded = await auth.reloadAfterUnauthorized(staleToken);
    expect(reloaded?.accessToken).toBe(freshToken);
    const listed = await client.listDots();
    expect(listed.items).toEqual([]);
  });

  it("circuit-breaks CelsiusClient immediately on 401/403 without reconnect looping", async () => {
    const token = createMockJwt({ accountId: "acct-1" });
    const { dir } = await writeAuthFile({
      auth_mode: "chatgpt",
      tokens: { access_token: token, account_id: "acct-1" },
    });
    const server = new MockDotsServer({
      validTokens: [token],
      celsiusRejectStatus: 403,
    });
    await server.start();
    servers.push(server);

    const auth = new CodexReadOnlyAuthProvider({ environment: { CODEX_HOME: dir } });
    const calpico = new CalpicoClient({ auth, baseUrl: server.baseUrl });

    const authFailure = new Promise<OpenAiDotsError>((resolve) => {
      const celsius = new CelsiusClient({
        auth,
        calpico,
        roomId: "room-1",
        origin: server.baseUrl,
        reconnectMinMs: 20,
        reconnectMaxMs: 40,
        onAuthFailure: (err) => {
          resolve(err);
          celsius.close();
        },
      });
      celsius.start();
    });

    const err = await authFailure;
    expect(err.status).toBe(403);
    const reqCountAtFailure = server.receivedRequests.length;
    await new Promise((r) => setTimeout(r, 80));
    // Must not keep reconnecting after circuit breaker trips.
    expect(server.receivedRequests.length).toBe(reqCountAtFailure);
  });
});
