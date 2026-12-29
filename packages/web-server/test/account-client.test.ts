import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { ACCOUNT_CHANGED_EVENT } from "@codexhost/shared-contracts";
import { WebSocketServer } from "ws";
import { AccountClient } from "../src/account-client.ts";
import { createRelayAccountOptions } from "../src/account-rpc.ts";
import { ACCOUNT_SESSION_FILENAME } from "../src/account-store.ts";
import { connectRelayV2 } from "../src/remote-relay-v2/client.ts";
import { RemoteRelay } from "../src/remote-relay/state.ts";
import { RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";

function makeTempDir(prefix = "codexhost-account-test-"): {
  dir: string;
  data: DataDir;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    dir,
    data: new DataDir(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: "test-k1" })).toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.fakesig`;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 5_000,
  label = "condition",
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("AccountClient & Official Relay v2 relayToken integration", () => {
  it("defaults to official account URL, supports env/option overrides, persists 0600, and recovers from corrupt file", async () => {
    const tmp = makeTempDir();
    try {
      const defaultClient = new AccountClient({ data: tmp.data, env: {} });
      assert.equal(defaultClient.serviceUrl, "https://account.chost.dev");
      assert.equal(defaultClient.status().state, "signed-out");
      defaultClient.close();

      const envClient = new AccountClient({
        data: tmp.data,
        env: { CODEXHOST_ACCOUNT_URL: "http://127.0.0.1:8787/" },
      });
      assert.equal(envClient.serviceUrl, "http://127.0.0.1:8787");
      envClient.close();

      // Corrupt session file safely falls back to signed-out without throwing.
      writeFileSync(tmp.data.path(ACCOUNT_SESSION_FILENAME), "{broken-json", { mode: 0o644 });
      const recovered = new AccountClient({ data: tmp.data, env: {} });
      assert.equal(recovered.status().state, "signed-out");
      recovered.close();
    } finally {
      tmp.cleanup();
    }
  });

  for (const phase of ["start", "poll"]) {
    it(`releases an expired SSH binding while the device ${phase} is stalled`, async (t) => {
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_800_000_000_000 });
      const tmp = makeTempDir();
      const stalled = Promise.withResolvers<Response>();
      let stalledSignal: AbortSignal | undefined;
      let lastChange: unknown;
      const client = new AccountClient({
        data: tmp.data,
        serviceUrl: "https://account.example.test",
        events: {
          emit(event, status) {
            if (event === ACCOUNT_CHANGED_EVENT) lastChange = status;
          },
        },
        fetchImpl: async (url, init) => {
          if (!stalledSignal && String(url).endsWith(`/v1/device/${phase}`)) {
            stalledSignal = init?.signal ?? undefined;
            return stalled.promise;
          }
          return Response.json({
            deviceCode: "device-code",
            userCode: "ABCD-EFGH",
            verificationUri: "https://account.example.test/device",
            verificationUriComplete: "https://account.example.test/device?user_code=ABCD-EFGH",
            expiresIn: 2,
            interval: 1,
          });
        },
      });
      try {
        const binding = client.loginStart({
          expectedUserId: "user-1",
          expiresAt: Date.now() + (phase === "start" ? 2_000 : 30_000),
          signal: new AbortController().signal,
          onConflict: () => assert.fail("unexpected account conflict"),
        });
        if (phase === "poll") await binding;
        t.mock.timers.tick(1_999);
        assert.equal(stalledSignal?.aborted, false);
        await assert.rejects(client.loginStart(), { code: "account/busy" });
        t.mock.timers.tick(1);
        assert.equal(client.loginInProgress, false);
        assert.equal(stalledSignal?.aborted, true);
        assert.equal(client.status().state, "signed-out");
        if (phase === "poll") assert.deepEqual(lastChange, client.status());
        const ordinary = await client.loginStart();
        if (phase === "start") {
          stalled.resolve(new Response(null, { status: 503 }));
          await assert.rejects(binding, { name: "AbortError" });
        } else {
          stalled.resolve(new Response(null, { status: 410 }));
          await new Promise((resolve) => setImmediate(resolve));
        }
        assert.equal(client.status().lastError, undefined);
        assert.deepEqual(client.status().pendingDeviceCode, ordinary);
        assert.equal(client.status().state, "signing-in");
      } finally {
        client.close();
        tmp.cleanup();
      }
    });
  }

  it("completes RFC 8628 Device Code login, persists 0600 session, supports cancel, logout, and delete", async () => {
    const tmp = makeTempDir();
    let pollStep = 0;
    let logoutCalled = 0;
    let deleteCalled = 0;

    const server = createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "POST" && url === "/v1/device/start") {
        sendJson(res, 200, {
          deviceCode: "dev-code-1",
          userCode: "ABCD-EFGH",
          verificationUri: "https://account.example.test/device",
          verificationUriComplete: "https://account.example.test/device?user_code=ABCD-EFGH",
          expiresIn: 300,
          interval: 0.02,
        });
        return;
      }
      if (req.method === "POST" && url === "/v1/device/poll") {
        pollStep += 1;
        if (pollStep === 1) {
          sendJson(res, 200, { status: "pending" });
          return;
        }
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          status: "approved",
          accessToken: makeFakeJwt({ sub: "user-1", iat: nowSec, exp: nowSec + 3600 }),
          refreshToken: "rt-initial-1",
          relayToken: makeFakeJwt({
            sub: "user-1",
            tier: "free",
            iat: nowSec,
            exp: nowSec + 3600,
          }),
          user: {
            id: "user-1",
            displayName: "Alice",
            email: "alice@example.com",
            tier: "free",
            providers: ["github"],
          },
        });
        return;
      }
      if (req.method === "POST" && url === "/v1/auth/logout") {
        logoutCalled += 1;
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "DELETE" && url === "/v1/me") {
        deleteCalled += 1;
        assert.equal(req.headers.authorization?.startsWith("Bearer "), true);
        sendJson(res, 200, { deleted: true });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const emitted: unknown[] = [];
    const events = {
      emit(event: string, ...args: unknown[]) {
        if (event === ACCOUNT_CHANGED_EVENT) emitted.push(args[0]);
      },
    };

    const client = new AccountClient({
      data: tmp.data,
      events,
      serviceUrl: `http://127.0.0.1:${port}`,
      minPollIntervalMs: 15,
    });

    try {
      // An ordinary login cannot replace an SSH login, even before the device code arrives.
      const bindingRequest = client.loginStart({
        expectedUserId: "user-1",
        expiresAt: Date.now() + 60_000,
        signal: new AbortController().signal,
        onConflict: () => assert.fail("unexpected account conflict"),
      });
      assert.throws(() => client.loginCancel(), { code: "account/busy" });
      await assert.rejects(client.loginStart(), { code: "account/busy" });
      const binding = await bindingRequest;
      await assert.rejects(client.loginStart(), { code: "account/busy" });
      await waitFor(() => client.deviceLoginApproval(binding, "check") === "approved");
      await assert.rejects(client.loginStart(), { code: "account/busy" });
      assert.equal(client.deviceLoginApproval(binding, "check"), "approved");
      assert.throws(() => client.loginCancel(), { code: "account/busy" });
      client.cancelBindingLogin(binding);

      // Ordinary logins still replace each other.
      await client.loginStart();
      const cancelledPending = await client.loginStart();
      assert.equal(cancelledPending.userCode, "ABCD-EFGH");
      assert.equal(client.status().state, "signing-in");
      const cancelledStatus = client.loginCancel();
      assert.equal(cancelledStatus.state, "signed-out");
      assert.equal(cancelledStatus.pendingDeviceCode, undefined);

      // Reset pollStep and run full login to completion
      pollStep = 0;
      const relayEvents: string[] = [];
      client.onRelayTokenChange((token) => relayEvents.push(token));

      const pending = await client.loginStart();
      assert.equal(
        pending.verificationUriComplete,
        "https://account.example.test/device?user_code=ABCD-EFGH",
      );

      await waitFor(() => client.status().state === "signed-in", 3_000, "device code sign-in");
      assert.equal(client.status().user?.displayName, "Alice");
      assert.ok(client.currentRelayToken());
      assert.equal(relayEvents.length, 1);

      const sessionPath = tmp.data.path(ACCOUNT_SESSION_FILENAME);
      if (process.platform !== "win32") {
        const mode = statSync(sessionPath).mode & 0o777;
        assert.equal(mode, 0o600);
      }
      const saved = JSON.parse(readFileSync(sessionPath, "utf8")) as Record<string, unknown>;
      assert.equal(saved.refreshToken, "rt-initial-1");
      assert.equal(saved.accessToken, undefined);
      assert.equal(saved.relayToken, undefined);

      // Test logout
      const afterLogout = await client.logout();
      assert.equal(afterLogout.state, "signed-out");
      assert.equal(logoutCalled, 1);
      assert.equal(relayEvents.at(-1), "");
      assert.equal(client.currentRelayToken(), undefined);

      // Sign in again and test deleteAccount notifies onRelayTokenChange("") listeners
      pollStep = 1;
      await client.loginStart();
      await waitFor(() => client.status().state === "signed-in", 3_000, "second sign-in");
      relayEvents.length = 0;
      const afterDelete = await client.deleteAccount();
      assert.equal(afterDelete.state, "signed-out");
      assert.equal(deleteCalled, 1);
      assert.equal(relayEvents.at(-1), "");
      assert.ok(emitted.length >= 4);
    } finally {
      client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tmp.cleanup();
    }
  });

  it("proactively refreshes tokens, handles 401 retry, and clears session when refresh is revoked", async () => {
    const tmp = makeTempDir();
    let refreshCount = 0;
    let revokeRefresh = false;
    let protectedCallCount = 0;

    const server = createServer(async (req, res) => {
      const url = req.url ?? "/";
      if (req.method === "POST" && url === "/v1/auth/refresh") {
        const body = await readJsonBody(req);
        refreshCount += 1;
        if (revokeRefresh) {
          sendJson(res, 401, { error: "revoked" });
          return;
        }
        assert.equal(body.refreshToken, refreshCount === 1 ? "rt-0" : "rt-1");
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          accessToken: makeFakeJwt({
            sub: "u1",
            n: refreshCount,
            iat: nowSec,
            exp: nowSec + 3600,
          }),
          refreshToken: `rt-${refreshCount}`,
          relayToken: makeFakeJwt({
            sub: "u1",
            n: refreshCount,
            iat: nowSec,
            exp: nowSec + 3600,
          }),
          user: { id: "u1", displayName: "Bob", tier: "free" },
        });
        return;
      }
      if (req.method === "GET" && url === "/v1/me") {
        protectedCallCount += 1;
        if (protectedCallCount === 1) {
          sendJson(res, 401, { error: "expired" });
          return;
        }
        sendJson(res, 200, {
          user: { id: "u1", displayName: "Bob Updated", tier: "free" },
          syncUsage: { usedBytes: 120, quotaBytes: 20_971_520 },
        });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    writeFileSync(
      tmp.data.path(ACCOUNT_SESSION_FILENAME),
      JSON.stringify({
        version: 1,
        refreshToken: "rt-0",
        user: { id: "u1", displayName: "Bob", tier: "free" },
        syncConfig: {
          enabled: true,
          backend: "official",
          domains: { roles: true, preferences: true, skills: false },
        },
      }),
      { mode: 0o600 },
    );
    chmodSync(tmp.data.path(ACCOUNT_SESSION_FILENAME), 0o600);

    const relayTokens: string[] = [];
    const client = new AccountClient({
      data: tmp.data,
      serviceUrl: `http://127.0.0.1:${port}`,
      isOfficialRelayActive: () => true,
      onRelayTokenChanged: (t) => relayTokens.push(t),
    });

    try {
      client.start();
      await waitFor(
        () => refreshCount >= 1 && Boolean(client.currentRelayToken()),
        3_000,
        "startup refresh",
      );
      assert.equal(relayTokens.length, 1);

      // 401 on /v1/me triggers single-flight refresh & automatic retry
      const profile = await client.fetchProfileAndUsage();
      assert.equal(protectedCallCount, 2);
      assert.equal(refreshCount, 2);
      assert.equal(profile.user.displayName, "Bob Updated");
      assert.equal(relayTokens.length, 2);

      // Revoked refresh token gracefully clears back to signed-out with friendly lastError
      revokeRefresh = true;
      const ok = await client.refreshSession();
      assert.equal(ok, false);
      assert.equal(client.status().state, "signed-out");
      assert.ok(client.status().lastError?.includes("sign in again"));
      assert.equal(relayTokens.at(-1), "");
    } finally {
      client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tmp.cleanup();
    }
  });

  it("waits for an in-flight refresh before shutdown so update handoff keeps the rotated token", async () => {
    const tmp = makeTempDir();
    let refreshStartedResolve: (() => void) | undefined;
    const refreshStarted = new Promise<void>((resolve) => {
      refreshStartedResolve = resolve;
    });
    let releaseRefresh: (() => void) | undefined;
    const refreshRelease = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const server = createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/v1/auth/refresh") {
        await readJsonBody(req);
        refreshStartedResolve?.();
        await refreshRelease;
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          accessToken: makeFakeJwt({ sub: "u-handoff", iat: nowSec, exp: nowSec + 3600 }),
          refreshToken: "rt-rotated",
          relayToken: makeFakeJwt({ sub: "u-handoff", iat: nowSec, exp: nowSec + 3600 }),
          user: { id: "u-handoff", displayName: "Handoff", tier: "free" },
        });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    writeFileSync(
      tmp.data.path(ACCOUNT_SESSION_FILENAME),
      JSON.stringify({
        version: 1,
        refreshToken: "rt-before-update",
        user: { id: "u-handoff", displayName: "Handoff", tier: "free" },
        syncConfig: {
          enabled: true,
          backend: "official",
          domains: { roles: true, preferences: true, skills: false },
        },
      }),
      { mode: 0o600 },
    );

    const client = new AccountClient({
      data: tmp.data,
      serviceUrl: `http://127.0.0.1:${port}`,
      isOfficialRelayActive: () => true,
    });
    try {
      client.start();
      await refreshStarted;
      const closing = Promise.resolve(client.close());
      let closed = false;
      void closing.then(() => {
        closed = true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(closed, false);

      releaseRefresh?.();
      await closing;
      const saved = JSON.parse(
        readFileSync(tmp.data.path(ACCOUNT_SESSION_FILENAME), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(saved.refreshToken, "rt-rotated");

      const restarted = new AccountClient({
        data: tmp.data,
        serviceUrl: `http://127.0.0.1:${port}`,
      });
      assert.equal(restarted.status().state, "signed-in");
      await restarted.close();
    } finally {
      releaseRefresh?.();
      await client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tmp.cleanup();
    }
  });

  it("aborts and bounds close() when an in-flight refresh hangs past timeout", async () => {
    const tmp = makeTempDir();
    let refreshStartedResolve: (() => void) | undefined;
    const refreshStarted = new Promise<void>((resolve) => {
      refreshStartedResolve = resolve;
    });
    let signalAborted = false;
    let releaseRefresh: (() => void) | undefined;
    const refreshRelease = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    writeFileSync(
      tmp.data.path(ACCOUNT_SESSION_FILENAME),
      JSON.stringify({
        version: 1,
        refreshToken: "rt-before-hang",
        user: { id: "u-hang", displayName: "Hang", tier: "free" },
        syncConfig: {
          enabled: true,
          backend: "official",
          domains: { roles: true, preferences: true, skills: false },
        },
      }),
      { mode: 0o600 },
    );

    const client = new AccountClient({
      data: tmp.data,
      serviceUrl: "http://127.0.0.1:1",
      isOfficialRelayActive: () => true,
      closeDrainTimeoutMs: 60,
      fetchImpl: async (_url, init) => {
        refreshStartedResolve?.();
        init?.signal?.addEventListener(
          "abort",
          () => {
            signalAborted = true;
            releaseRefresh?.();
          },
          { once: true },
        );
        await refreshRelease;
        return new Response(
          JSON.stringify({
            accessToken: "late-access",
            refreshToken: "rt-late",
            user: { id: "u-hang", displayName: "Hang", tier: "free" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    try {
      client.start();
      await refreshStarted;
      const startedAt = Date.now();
      await client.close();
      const elapsedMs = Date.now() - startedAt;

      assert.equal(signalAborted, true);
      assert.ok(elapsedMs < 2_000, `expected bounded close(), took ${elapsedMs}ms`);
      await new Promise((resolve) => setImmediate(resolve));
      const saved = JSON.parse(
        readFileSync(tmp.data.path(ACCOUNT_SESSION_FILENAME), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(saved.refreshToken, "rt-before-hang");
    } finally {
      releaseRefresh?.();
      await client.close();
      tmp.cleanup();
    }
  });

  it("does not abort a slow in-flight refresh outside shutdown and persists its rotated token", async () => {
    const tmp = makeTempDir();
    let refreshStartedResolve: (() => void) | undefined;
    const refreshStarted = new Promise<void>((resolve) => {
      refreshStartedResolve = resolve;
    });
    let signalAborted = false;
    let releaseRefresh: (() => void) | undefined;
    const refreshRelease = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });

    writeFileSync(
      tmp.data.path(ACCOUNT_SESSION_FILENAME),
      JSON.stringify({
        version: 1,
        refreshToken: "rt-before-slow",
        user: { id: "u-slow", displayName: "Slow", tier: "free" },
        syncConfig: {
          enabled: true,
          backend: "official",
          domains: { roles: true, preferences: true, skills: false },
        },
      }),
      { mode: 0o600 },
    );

    const client = new AccountClient({
      data: tmp.data,
      serviceUrl: "http://127.0.0.1:1",
      closeDrainTimeoutMs: 40,
      fetchImpl: async (_url, init) => {
        refreshStartedResolve?.();
        init?.signal?.addEventListener(
          "abort",
          () => {
            signalAborted = true;
          },
          { once: true },
        );
        await refreshRelease;
        const nowSec = Math.floor(Date.now() / 1000);
        return new Response(
          JSON.stringify({
            accessToken: makeFakeJwt({ sub: "u-slow", iat: nowSec, exp: nowSec + 3600 }),
            refreshToken: "rt-slow-rotated",
            user: { id: "u-slow", displayName: "Slow", tier: "free" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    try {
      const refreshing = client.refreshSession();
      await refreshStarted;
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(signalAborted, false);

      releaseRefresh?.();
      const ok = await refreshing;
      assert.equal(ok, true);
      assert.equal(signalAborted, false);
      const saved = JSON.parse(
        readFileSync(tmp.data.path(ACCOUNT_SESSION_FILENAME), "utf8"),
      ) as Record<string, unknown>;
      assert.equal(saved.refreshToken, "rt-slow-rotated");
    } finally {
      releaseRefresh?.();
      await client.close();
      tmp.cleanup();
    }
  });

  it("injects relayToken and sends refresh_auth ONLY to official Relay v2 nodes, never self-hosted", async () => {
    const receivedMessages: Array<Record<string, unknown>> = [];
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const wsPort = (wss.address() as { port: number }).port;
    const wsUrl = `http://127.0.0.1:${wsPort}`;

    let currentSocketOpen = false;
    wss.on("connection", (ws, req) => {
      if (req.url === "/v2/host") {
        currentSocketOpen = true;
        ws.send(JSON.stringify({ type: "challenge", nonce: "nonce-1" }));
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          receivedMessages.push(msg);
          if (msg.type === "register") {
            ws.send(
              JSON.stringify({
                type: "registered",
                hostId: msg.hostId,
                heartbeatIntervalMs: 30_000,
              }),
            );
          }
        });
        ws.on("close", () => {
          currentSocketOpen = false;
        });
      }
    });

    const httpServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: 2, features: [] }));
    });

    // 1. Official Relay v2 receives RegisterMessage.relayToken and refresh_auth updates
    const officialTmp = makeTempDir("codexhost-official-relay-");
    let relayTokenValue: string | undefined = "rt-jwt-official-1";
    const officialRelay = new RemoteRelay(
      officialTmp.data,
      true,
      httpServer,
      new RequestTrust(),
      undefined,
      {
        localPort: () => 4400,
        getPskCandidates: () => ["psk-1"],
        getRelayToken: () => relayTokenValue,
        fetchNodes: async () => ({
          ok: true,
          nodes: [{ id: "us-test", url: wsUrl, tier: "official", healthy: true }],
          pinnedNodes: [],
        }),
        connectV2: connectRelayV2,
      },
    );

    try {
      officialRelay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await waitFor(
        () => receivedMessages.some((m) => m.type === "register"),
        3_000,
        "official register message",
      );
      const officialRegister = receivedMessages.find((m) => m.type === "register");
      assert.equal(officialRegister?.relayToken, "rt-jwt-official-1");
      assert.equal(currentSocketOpen, true);

      // Update relayToken while connected -> sends refresh_auth without reconnecting
      relayTokenValue = "rt-jwt-official-2";
      officialRelay.refreshRelayAuth("rt-jwt-official-2");
      await waitFor(
        () =>
          receivedMessages.some(
            (m) => m.type === "refresh_auth" && m.relayToken === "rt-jwt-official-2",
          ),
        3_000,
        "official refresh_auth update",
      );

      // Logout -> sends refresh_auth with empty string ""
      relayTokenValue = undefined;
      officialRelay.refreshRelayAuth("");
      await waitFor(
        () => receivedMessages.some((m) => m.type === "refresh_auth" && m.relayToken === ""),
        3_000,
        "official refresh_auth clear",
      );
      assert.equal(currentSocketOpen, true);
    } finally {
      officialRelay.close();
      officialTmp.cleanup();
    }

    // 2. Self-hosted Relay v2 MUST NEVER receive relayToken on register or refresh_auth
    receivedMessages.length = 0;
    const selfHostedTmp = makeTempDir("codexhost-selfhosted-relay-");
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    void privateKey;
    void publicKey;
    const selfHostedRelay = new RemoteRelay(
      selfHostedTmp.data,
      true,
      httpServer,
      new RequestTrust(),
      undefined,
      {
        localPort: () => 4400,
        getPskCandidates: () => ["psk-1"],
        getRelayToken: () => "secret-official-jwt-must-not-leak",
        connectV2: connectRelayV2,
      },
    );

    try {
      selfHostedRelay.setEnabled(true, undefined, {
        kind: "self-hosted",
        protocol: "v2",
        relayUrl: wsUrl,
      });
      await waitFor(
        () => receivedMessages.some((m) => m.type === "register"),
        3_000,
        "self-hosted register message",
      );
      const selfHostedRegister = receivedMessages.find((m) => m.type === "register");
      assert.equal(selfHostedRegister?.relayToken, undefined);
      assert.equal("relayToken" in (selfHostedRegister ?? {}), false);

      selfHostedRelay.refreshRelayAuth("secret-official-jwt-must-not-leak");
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(
        receivedMessages.some((m) => m.type === "refresh_auth"),
        false,
      );
    } finally {
      selfHostedRelay.close();
      selfHostedTmp.cleanup();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("uses relative JWT TTL and safe retry floor when local clock is ahead of server (no 50ms refresh storm)", async () => {
    const tmp = makeTempDir("codexhost-clock-skew-");
    let refreshCalls = 0;
    const realNowSec = Math.floor(Date.now() / 1000);
    // Simulate local clock running 2 hours ahead of server clock.
    const skewedNowMs = (realNowSec + 2 * 3600) * 1000;

    const server = createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/v1/auth/refresh") {
        refreshCalls += 1;
        sendJson(res, 200, {
          accessToken: makeFakeJwt({
            sub: "u-skew",
            n: refreshCalls,
            iat: realNowSec,
            exp: realNowSec + 3600,
          }),
          refreshToken: `rt-skew-${refreshCalls}`,
          relayToken: makeFakeJwt({
            sub: "u-skew",
            n: refreshCalls,
            iat: realNowSec,
            exp: realNowSec + 3600,
          }),
          user: { id: "u-skew", displayName: "Skew", tier: "free" },
        });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    writeFileSync(
      tmp.data.path(ACCOUNT_SESSION_FILENAME),
      JSON.stringify({
        version: 1,
        refreshToken: "rt-skew-0",
        user: { id: "u-skew", displayName: "Skew", tier: "free" },
      }),
      { mode: 0o600 },
    );

    const client = new AccountClient({
      data: tmp.data,
      serviceUrl: `http://127.0.0.1:${port}`,
      now: () => skewedNowMs,
    });
    const relayListenerEvents: string[] = [];
    client.onRelayTokenChange((token) => relayListenerEvents.push(token));

    try {
      const ok = await client.refreshSession();
      assert.equal(ok, true);
      assert.equal(refreshCalls, 1);

      // Even though expMs < skewedNowMs, relative TTL is 1h so neither timer nor ensureValidAccessToken spins.
      await new Promise((resolve) => setTimeout(resolve, 250));
      assert.equal(refreshCalls, 1);
      await client.ensureValidAccessToken();
      await client.ensureValidAccessToken();
      assert.equal(refreshCalls, 1);
      assert.ok(relayListenerEvents.at(-1));
    } finally {
      client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tmp.cleanup();
    }
  });

  it("refreshes accessToken strictly on demand with zero periodic requests when official Relay v2 is inactive", async () => {
    const tmp = makeTempDir("codexhost-ondemand-refresh-");
    let refreshCalls = 0;
    let fakeNowMs = 1_766_600_000_000;
    let officialRelayActive = false;

    const server = createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/v1/auth/refresh") {
        refreshCalls += 1;
        const nowSec = Math.floor(fakeNowMs / 1000);
        sendJson(res, 200, {
          accessToken: makeFakeJwt({
            sub: "u-od",
            n: refreshCalls,
            iat: nowSec,
            exp: nowSec + 900,
          }),
          refreshToken: `rt-od-${refreshCalls}`,
          relayToken: makeFakeJwt({
            sub: "u-od",
            n: refreshCalls,
            iat: nowSec,
            exp: nowSec + 3600,
          }),
          user: { id: "u-od", displayName: "OnDemand", tier: "free" },
        });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    writeFileSync(
      tmp.data.path(ACCOUNT_SESSION_FILENAME),
      JSON.stringify({
        version: 1,
        refreshToken: "rt-od-0",
        user: { id: "u-od", displayName: "OnDemand", tier: "free" },
      }),
      { mode: 0o600 },
    );

    const client = new AccountClient({
      data: tmp.data,
      serviceUrl: `http://127.0.0.1:${port}`,
      isOfficialRelayActive: () => officialRelayActive,
      now: () => fakeNowMs,
      refreshLeadMs: 5 * 60_000,
    });

    try {
      // Startup with official Relay v2 inactive -> 0 Cloudflare requests
      client.start();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(refreshCalls, 0);
      assert.equal(client.currentAccessToken(), undefined);

      // On-demand call fetches accessToken once
      const tok1 = await client.ensureValidAccessToken();
      assert.ok(tok1);
      assert.equal(refreshCalls, 1);

      // Calling again while valid does not refresh
      const tok1Again = await client.ensureValidAccessToken();
      assert.equal(tok1Again, tok1);
      assert.equal(refreshCalls, 1);

      // Even after 11 minutes (past 15m - 5m lead), NO background timer fires while idle
      fakeNowMs += 11 * 60_000;
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(refreshCalls, 1);

      // Next explicit on-demand call refreshes accessToken
      const tok2 = await client.ensureValidAccessToken();
      assert.notEqual(tok2, tok1);
      assert.equal(refreshCalls, 2);

      // Turning official Relay v2 on schedules renewal (not immediate since relayToken still has >45m)
      officialRelayActive = true;
      client.notifyOfficialRelayActivityChanged();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(refreshCalls, 2);

      // Turning official Relay v2 off clears timer cleanly
      officialRelayActive = false;
      client.notifyOfficialRelayActivityChanged();
      assert.equal(refreshCalls, 2);
    } finally {
      client.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      tmp.cleanup();
    }
  });

  it("refreshes relayToken before first official register when switching from self-hosted to official Relay v2, and flushes mid-handshake refreshAuth", async () => {
    const tmp = makeTempDir("codexhost-switch-official-");
    let refreshCalls = 0;
    const receivedMessages: Array<Record<string, unknown>> = [];
    let holdNextRegistered: (() => void) | undefined;

    const accountServer = createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/v1/auth/refresh") {
        refreshCalls += 1;
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          accessToken: makeFakeJwt({
            sub: "u-sw",
            n: refreshCalls,
            iat: nowSec,
            exp: nowSec + 3600,
          }),
          refreshToken: `rt-sw-${refreshCalls}`,
          relayToken: makeFakeJwt({
            sub: "u-sw",
            n: refreshCalls,
            iat: nowSec,
            exp: nowSec + 3600,
          }),
          user: { id: "u-sw", displayName: "Switcher", tier: "free" },
        });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });
    await new Promise<void>((resolve) => accountServer.listen(0, "127.0.0.1", resolve));
    const accountPort = (accountServer.address() as { port: number }).port;

    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const wsPort = (wss.address() as { port: number }).port;
    const wsUrl = `http://127.0.0.1:${wsPort}`;

    wss.on("connection", (ws, req) => {
      if (req.url === "/v2/host") {
        ws.send(JSON.stringify({ type: "challenge", nonce: "nonce-switch" }));
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString()) as Record<string, unknown>;
          receivedMessages.push(msg);
          if (msg.type === "register") {
            const reply = () =>
              ws.send(
                JSON.stringify({
                  type: "registered",
                  hostId: msg.hostId,
                  heartbeatIntervalMs: 30_000,
                }),
              );
            if (holdNextRegistered) {
              const prev = holdNextRegistered;
              holdNextRegistered = () => {
                prev();
                reply();
              };
            } else {
              reply();
            }
          }
        });
      }
    });

    writeFileSync(
      tmp.data.path(ACCOUNT_SESSION_FILENAME),
      JSON.stringify({
        version: 1,
        refreshToken: "rt-sw-0",
        user: { id: "u-sw", displayName: "Switcher", tier: "free" },
      }),
      { mode: 0o600 },
    );

    const httpServer = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ version: 2, features: [] }));
    });
    const relayRef: { current?: RemoteRelay } = {};
    const accountClient = new AccountClient({
      data: tmp.data,
      serviceUrl: `http://127.0.0.1:${accountPort}`,
      isOfficialRelayActive: () => relayRef.current?.isOfficialV2Active() === true,
    });
    const relay = new RemoteRelay(tmp.data, true, httpServer, new RequestTrust(), undefined, {
      localPort: () => 4400,
      getPskCandidates: () => ["psk-1"],
      fetchNodes: async () => ({
        ok: true,
        nodes: [{ id: "us-test", url: wsUrl, tier: "official", healthy: true }],
        pinnedNodes: [],
      }),
      connectV2: connectRelayV2,
      ...createRelayAccountOptions({ accountClient, syncEngine: {} as never }, () => undefined),
    });
    relayRef.current = relay;
    accountClient.onRelayTokenChange((token) => relay.refreshRelayAuth(token));

    let midHandshakeHandle: ReturnType<typeof connectRelayV2> | undefined;
    try {
      // 1. Start on self-hosted Relay v2 -> 0 token refreshes and register omits relayToken.
      accountClient.start();
      relay.setEnabled(true, undefined, {
        kind: "self-hosted",
        protocol: "v2",
        relayUrl: wsUrl,
      });
      await waitFor(
        () => receivedMessages.some((m) => m.type === "register"),
        3_000,
        "self-hosted register",
      );
      assert.equal(refreshCalls, 0);
      assert.equal(receivedMessages[0]?.relayToken, undefined);

      // 2. Switch from self-hosted to official Relay v2 -> pre-refreshes relayToken before first register.
      receivedMessages.length = 0;
      relay.setEnabled(false);
      relay.setEnabled(true, undefined, { kind: "official", protocol: "v2" });
      await waitFor(
        () => receivedMessages.some((m) => m.type === "register"),
        3_000,
        "official register after switch",
      );
      const officialReg = receivedMessages.find((m) => m.type === "register");
      assert.equal(refreshCalls, 1);
      assert.equal(typeof officialReg?.relayToken, "string");
      assert.ok((officialReg?.relayToken as string).length > 0);
      assert.equal(officialReg?.relayToken, accountClient.currentRelayToken());

      // 3. Even if refreshAuth arrives mid-handshake before `registered`, connectRelayV2 flushes it once registered.
      receivedMessages.length = 0;
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      let releaseRegistered = () => undefined;
      holdNextRegistered = () => undefined;
      midHandshakeHandle = connectRelayV2({
        relayUrl: wsUrl,
        identity: {
          id: "hostmidhandshake0000000001",
          privateKey,
          publicKey: publicKey.export({ format: "der", type: "spki" }),
        },
        appVersion: "0.62.0",
        localPort: () => 4400,
        getPskCandidates: () => ["psk-1"],
        getRelayToken: () => undefined,
        connecting: () => undefined,
        registered: () => undefined,
        stopped: () => undefined,
      });
      await waitFor(
        () => receivedMessages.some((m) => m.type === "register"),
        3_000,
        "mid-handshake register without token",
      );
      assert.equal(receivedMessages[0]?.relayToken, undefined);
      midHandshakeHandle.refreshAuth("rt-queued-mid-handshake");
      releaseRegistered = holdNextRegistered;
      holdNextRegistered = undefined;
      releaseRegistered();
      await waitFor(
        () =>
          receivedMessages.some(
            (m) => m.type === "refresh_auth" && m.relayToken === "rt-queued-mid-handshake",
          ),
        3_000,
        "queued refresh_auth flushed after registered",
      );
    } finally {
      midHandshakeHandle?.close();
      relay.close();
      accountClient.close();
      accountServer.closeAllConnections();
      await new Promise<void>((resolve) => accountServer.close(() => resolve()));
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      tmp.cleanup();
    }
  });
});
