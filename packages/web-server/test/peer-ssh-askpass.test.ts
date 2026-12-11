import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { it } from "node:test";
import WebSocket from "ws";
import * as c from "@codexhost/shared-contracts";
import { AccessTokenStore } from "../src/access-tokens.ts";
import { AccessAuth, CredentialConnections, LOCAL_CREDENTIAL } from "../src/auth.ts";
import { createBrowserWebSocketServer } from "../src/browser-websocket.ts";
import { classifySshPrompt, SshAskpassBroker } from "../src/peer-ssh-askpass.ts";
import { isLocalConnection, RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcError, StreamRegistry, type StreamSink } from "../src/transport.ts";

const execFileAsync = promisify(execFile);

it("classifies host-key, passphrase, OTP, password, and generic SSH prompts", () => {
  assert.deepEqual(
    classifySshPrompt(
      "The authenticity of host 'example.com' can't be established.\nAre you sure you want to continue connecting (yes/no/[fingerprint])?",
    ),
    { kind: "host-key", echo: true },
  );
  assert.deepEqual(classifySshPrompt("Enter passphrase for key '/home/u/.ssh/id_ed25519':"), {
    kind: "passphrase",
    echo: false,
  });
  assert.deepEqual(classifySshPrompt("Verification code:"), { kind: "otp", echo: false });
  assert.deepEqual(classifySshPrompt("Enter one-time password:"), { kind: "otp", echo: false });
  assert.deepEqual(classifySshPrompt("alice@gpu-box's password:"), {
    kind: "password",
    echo: false,
  });
  assert.deepEqual(classifySshPrompt("Custom challenge:"), { kind: "generic", echo: false });
});

it("enforces Bearer auth, local and remote event delivery, sessionId ownership, auto-consume once, and cancellation", async (t) => {
  const localReceived: Array<{ event: string; payload: unknown }> = [];
  const remoteReceived: Array<{ event: string; payload: unknown }> = [];
  const waiters: Array<() => void> = [];
  const waitForEmittedCount = async (count: number) => {
    while (localReceived.length < count) {
      await new Promise<void>((resolve) => waiters.push(resolve));
    }
  };
  const makeSink = (
    id: string,
    local: boolean,
    bucket: Array<{ event: string; payload: unknown }>,
  ): StreamSink => ({
    id,
    local,
    closed: false,
    push(value) {
      const frame = value as { type?: string; event?: string; args?: unknown[] };
      if (frame.type === "emit" && typeof frame.event === "string") {
        bucket.push({ event: frame.event, payload: frame.args?.[0] });
        if (local) {
          for (const wake of waiters.splice(0)) wake();
        }
      }
    },
    end() {},
    fail() {},
    onClose() {},
  });

  const events = new EventHub("askpass-test");
  events.handler({}, makeSink("local-1", true, localReceived));
  events.handler({}, makeSink("remote-1", false, remoteReceived));

  const broker = new SshAskpassBroker(events, { promptTimeoutMs: 5_000 });
  t.after(() => broker.close());

  const session = await broker.openSession({
    host: "gpu.internal",
    sessionId: "sess-1",
    initialPassword: "first-attempt-secret",
  });
  t.after(() => session.close());

  assert.equal(session.token.length, 64);
  if (process.platform !== "win32") {
    assert.equal(statSync(session.executablePath).mode & 0o777, 0o700);
  }

  // 1. Rejects missing or wrong Bearer token.
  const unauth = await fetch(session.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ prompt: "alice@gpu.internal's password:" }),
  });
  assert.equal(unauth.status, 401);

  const wrongAuth = await fetch(session.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${"0".repeat(64)}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ prompt: "alice@gpu.internal's password:" }),
  });
  assert.equal(wrongAuth.status, 401);

  // 2. First password prompt consumes initialPassword automatically with NO UI event emitted.
  const firstPass = await fetch(session.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ prompt: "alice@gpu.internal's password:" }),
  });
  assert.equal(firstPass.status, 200);
  assert.deepEqual(await firstPass.json(), { ok: true, response: "first-attempt-secret" });
  assert.equal(localReceived.length, 0);
  assert.equal(remoteReceived.length, 0);

  // 3. Second password prompt (wrong first password) MUST emit UI prompt to both local and remote sessions.
  const secondPassPromise = fetch(session.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ prompt: "alice@gpu.internal's password:" }),
  });
  await waitForEmittedCount(1);
  assert.equal(localReceived[0]?.event, c.REMOTE_PEERS_SSH_AUTH_PROMPT_EVENT);
  assert.equal(remoteReceived[0]?.event, c.REMOTE_PEERS_SSH_AUTH_PROMPT_EVENT);
  assert.deepEqual(remoteReceived[0]?.payload, localReceived[0]?.payload);
  const secondPrompt = c.remotePeerSshAuthPromptSchema.parse(localReceived[0]?.payload);
  assert.equal(secondPrompt.kind, "password");
  assert.equal(secondPrompt.echo, false);
  assert.equal(secondPrompt.sessionId, "sess-1");
  assert.equal(secondPrompt.host, "gpu.internal");

  // Missing or mismatched sessionId must be rejected without consuming the pending prompt.
  assert.throws(
    () => broker.respond({ promptId: secondPrompt.promptId, response: "hijack" }),
    (err: unknown) => err instanceof RpcError && err.code === "remote/ssh-prompt-session-mismatch",
  );
  assert.throws(
    () =>
      broker.respond({
        promptId: secondPrompt.promptId,
        sessionId: "other-session",
        response: "hijack",
      }),
    (err: unknown) => err instanceof RpcError && err.code === "remote/ssh-prompt-session-mismatch",
  );

  broker.respond({
    promptId: secondPrompt.promptId,
    sessionId: "sess-1",
    response: "corrected-secret",
  });
  const secondPass = await secondPassPromise;
  assert.equal(secondPass.status, 200);
  assert.deepEqual(await secondPass.json(), { ok: true, response: "corrected-secret" });

  // 4. Host-key confirmation via fallback askpass executable (end-to-end child execution).
  const hostKeyArg = "Are you sure you want to continue connecting (yes/no/[fingerprint])?";
  const helperPromise =
    process.platform === "win32"
      ? execFileAsync(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", session.executablePath, hostKeyArg],
          { env: { ...process.env, ...session.env() } },
        )
      : execFileAsync(session.executablePath, [hostKeyArg], {
          env: { ...process.env, ...session.env() },
        });
  await waitForEmittedCount(2);
  assert.equal(remoteReceived.length, 2);
  assert.deepEqual(remoteReceived[1]?.payload, localReceived[1]?.payload);
  const hostKeyPrompt = c.remotePeerSshAuthPromptSchema.parse(localReceived[1]?.payload);
  assert.equal(hostKeyPrompt.kind, "host-key");
  assert.equal(hostKeyPrompt.echo, true);
  broker.respond({ promptId: hostKeyPrompt.promptId, sessionId: "sess-1", response: "yes" });
  const helperOutput = await helperPromise;
  assert.equal(helperOutput.stdout.trim(), "yes");

  // 5. OTP prompt cancellation causes askpass callback to return 403 and marks session canceled.
  const otpPromise = fetch(session.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ prompt: "Verification code:" }),
  });
  await waitForEmittedCount(3);
  const otpPrompt = c.remotePeerSshAuthPromptSchema.parse(localReceived[2]?.payload);
  assert.equal(otpPrompt.kind, "otp");
  assert.equal(otpPrompt.echo, false);
  broker.respond({ promptId: otpPrompt.promptId, sessionId: "sess-1", cancel: true });
  const otpRes = await otpPromise;
  assert.equal(otpRes.status, 403);
  assert.equal(session.wasCanceled(), true);

  // 6. Closing broker cleans up the temporary askpass executable.
  const helperPath = session.executablePath;
  broker.close();
  assert.equal(existsSync(helperPath), false);
});

it("handles broker.close() racing with openSession() without leaking a listening server", async () => {
  const events = new EventHub("askpass-close-race");
  const broker = new SshAskpassBroker(events, { promptTimeoutMs: 5_000 });
  const opening = broker.openSession({ host: "gpu.internal", sessionId: "sess-race" });
  broker.close();
  await assert.rejects(
    () => opening,
    (err: unknown) => err instanceof RpcError && err.code === "remote/offline",
  );
});

it("always assigns a non-empty sessionId and rejects respondAuth calls that omit it", async (t) => {
  const received: Array<{ event: string; payload: unknown }> = [];
  let wake: (() => void) | undefined;
  const events = new EventHub("askpass-default-session");
  events.handler(
    {},
    {
      id: "local-default",
      local: true,
      closed: false,
      push(value) {
        const frame = value as { type?: string; event?: string; args?: unknown[] };
        if (frame.type === "emit" && typeof frame.event === "string") {
          received.push({ event: frame.event, payload: frame.args?.[0] });
          wake?.();
        }
      },
      end() {},
      fail() {},
      onClose() {},
    },
  );
  const broker = new SshAskpassBroker(events, { promptTimeoutMs: 5_000 });
  t.after(() => broker.close());

  const session = await broker.openSession({ host: "gpu.internal" });
  t.after(() => session.close());

  const promptSeen = new Promise<void>((resolve) => {
    wake = resolve;
  });
  const reqPromise = fetch(session.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ prompt: "Verification code:" }),
  });
  await promptSeen;
  const prompt = c.remotePeerSshAuthPromptSchema.parse(received[0]?.payload);
  assert.ok(typeof prompt.sessionId === "string" && prompt.sessionId.length > 0);
  assert.throws(
    () => broker.respond({ promptId: prompt.promptId, response: "123456" }),
    (err: unknown) => err instanceof RpcError && err.code === "remote/ssh-prompt-session-mismatch",
  );
  broker.respond({ promptId: prompt.promptId, sessionId: prompt.sessionId, response: "123456" });
  const res = await reqPromise;
  assert.equal(res.status, 200);
});

it("broadcasts SSH auth prompts to authenticated remote and local WebSockets while rejecting unauthenticated upgrades", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-askpass-ws-auth-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const data = new DataDir(root);
  const tokens = new AccessTokenStore(data, { token: "local-askpass-test-token-123456" });
  t.after(() => tokens.close());
  const remoteToken = tokens.current().secret;

  const trust = new RequestTrust(undefined);
  const connections = new CredentialConnections();
  const auth = new AccessAuth(tokens, trust, connections);
  const events = new EventHub(root);
  const streams = new StreamRegistry();
  streams.register("$events", events.handler);
  const wss = createBrowserWebSocketServer();

  const server = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  server.on("upgrade", (request, socket, head) => {
    const path = (request.url ?? "").split("?")[0];
    if (!trust.sameOrigin(request)) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const upgradeCredential = auth.admitUpgrade(request, socket);
    if (upgradeCredential === undefined) return;
    const upgradeLocal = upgradeCredential === LOCAL_CREDENTIAL && isLocalConnection(request);
    if (path === "/api/remote.mux") {
      wss.handleUpgrade(request, socket, head, (ws) => streams.attach(ws, false, upgradeLocal));
    } else {
      socket.destroy();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    wss.close();
    server.close();
  });

  const { port } = server.address() as AddressInfo;
  const muxUrl = `ws://127.0.0.1:${String(port)}/api/remote.mux`;

  const openEventsSocket = async (token: string) => {
    const ws = new WebSocket(muxUrl, { headers: { authorization: `Bearer ${token}` } });
    t.after(() => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    });
    await once(ws, "open");
    const items: Array<{ type?: string; event?: string; args?: unknown[] }> = [];
    const waiters: Array<() => void> = [];
    ws.on("message", (raw) => {
      const frame = JSON.parse(String(raw)) as {
        type?: string;
        value?: { type?: string; event?: string; args?: unknown[] };
      };
      if (frame.type === "item" && frame.value) {
        items.push(frame.value);
        for (const wake of waiters.splice(0)) wake();
      }
    });
    ws.send(JSON.stringify({ type: "open", streamId: "events-1", endpoint: "$events" }));
    const waitFor = async (
      predicate: (item: { type?: string; event?: string; args?: unknown[] }) => boolean,
      timeoutMs = 2_000,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (true) {
        const match = items.find(predicate);
        if (match) return match;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new Error(`Timed out waiting for event frame; received ${JSON.stringify(items)}`);
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, remaining);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      }
    };
    await waitFor((item) => item.type === "ready");
    return { ws, items, waitFor };
  };

  // Unauthenticated and invalid-token upgrades MUST be rejected before subscribing to $events.
  for (const headers of [{}, { authorization: "Bearer invalid-token" }]) {
    const rejected = new WebSocket(muxUrl, { headers });
    rejected.on("error", () => undefined);
    const [, response] = (await once(rejected, "unexpected-response")) as [
      unknown,
      { statusCode?: number },
    ];
    rejected.terminate();
    assert.equal(response.statusCode, 401);
  }
  assert.equal(events.clientCount, 0);

  // Authenticated remote (non-local credential) and local WebSockets both subscribe to $events.
  const remoteClient = await openEventsSocket(remoteToken);
  const localClient = await openEventsSocket(tokens.localToken);
  assert.equal(events.clientCount, 2);

  const broker = new SshAskpassBroker(events, { promptTimeoutMs: 5_000 });
  t.after(() => broker.close());
  const session = await broker.openSession({
    host: "gpu-remote.internal",
    sessionId: "sess-remote-ws",
  });
  t.after(() => session.close());

  const askpassPromise = fetch(session.url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${session.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ prompt: "alice@gpu-remote.internal's password:" }),
  });

  const remoteEmit = await remoteClient.waitFor(
    (item) => item.type === "emit" && item.event === c.REMOTE_PEERS_SSH_AUTH_PROMPT_EVENT,
  );
  const localEmit = await localClient.waitFor(
    (item) => item.type === "emit" && item.event === c.REMOTE_PEERS_SSH_AUTH_PROMPT_EVENT,
  );

  const remotePrompt = c.remotePeerSshAuthPromptSchema.parse(remoteEmit.args?.[0]);
  const localPrompt = c.remotePeerSshAuthPromptSchema.parse(localEmit.args?.[0]);
  assert.deepEqual(remotePrompt, localPrompt);
  assert.equal(remotePrompt.host, "gpu-remote.internal");
  assert.equal(remotePrompt.sessionId, "sess-remote-ws");
  assert.equal(remotePrompt.kind, "password");

  broker.respond({
    promptId: remotePrompt.promptId,
    sessionId: remotePrompt.sessionId,
    response: "remote-approved-secret",
  });
  const res = await askpassPromise;
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { ok: true, response: "remote-approved-secret" });
});
