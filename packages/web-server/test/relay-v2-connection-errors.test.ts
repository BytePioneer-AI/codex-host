import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";
import type { WebRelayState } from "@codexhost/shared-contracts";
import { RequestTrust } from "../src/request-trust.ts";
import { DataDir } from "../src/store.ts";
import { relayIdentity } from "../src/remote-relay/identity.ts";
import { RemoteRelay } from "../src/remote-relay/state.ts";
import {
  classifyRelayV2Error,
  connectRelayV2,
  type RelayV2ConnectingDetail,
  type RelayV2ConnectingReason,
  type RelayV2StopReason,
} from "../src/remote-relay-v2/client.ts";
import { RELAY_V2_NO_CERT_CODE, RELAY_V2_PIN_MISMATCH_CODE } from "../src/remote-relay-v2/links.ts";

const certPath = fileURLToPath(new URL("./fixtures/relay/cert.pem", import.meta.url));
const keyPath = fileURLToPath(new URL("./fixtures/relay/key.pem", import.meta.url));
const selfSignedCredentials = {
  cert: readFileSync(certPath),
  key: readFileSync(keyPath),
};

function createTempData(t: TestContext): DataDir {
  const dir = mkdtempSync(join(tmpdir(), "relay-v2-err-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new DataDir(dir);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate() && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(predicate(), "condition did not become true before timeout");
}

function makeCodedError(code: string, message = code): NodeJS.ErrnoException {
  const err = new Error(message) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

it("classifies Relay v2 connection errors into stable WebRelayConnectionErrorCode values", () => {
  assert.equal(classifyRelayV2Error(makeCodedError("ETIMEDOUT")), "timeout");
  assert.equal(classifyRelayV2Error(makeCodedError("ECONNREFUSED")), "refused");
  assert.equal(
    classifyRelayV2Error(
      new AggregateError([makeCodedError("ECONNREFUSED")], "connect ECONNREFUSED"),
    ),
    "refused",
  );
  for (const code of ["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_FAIL"]) {
    assert.equal(classifyRelayV2Error(makeCodedError(code)), "dns", code);
  }
  assert.equal(classifyRelayV2Error(makeCodedError(RELAY_V2_PIN_MISMATCH_CODE)), "tls-pin");
  assert.equal(classifyRelayV2Error(makeCodedError(RELAY_V2_NO_CERT_CODE)), "tls-pin");
  for (const code of [
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "CERT_HAS_EXPIRED",
    "CERT_NOT_YET_VALID",
    "ERR_TLS_CERT_ALTNAME_INVALID",
    "UNABLE_TO_GET_ISSUER_CERT",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "ERR_TLS_HANDSHAKE_TIMEOUT",
    "EPROTO",
  ]) {
    assert.equal(classifyRelayV2Error(makeCodedError(code)), "tls-cert", code);
  }
  assert.equal(classifyRelayV2Error(new Error("generic failure")), "network");
  assert.equal(classifyRelayV2Error(makeCodedError("ECONNRESET")), "network");
});

it("propagates tls-pin mismatch and tls-cert failures without leaking pin or accessKey in logs", async (t) => {
  const httpsServer = createHttpsServer(selfSignedCredentials, (_req, res) => {
    res.writeHead(200);
    res.end();
  });
  httpsServer.listen(0, "127.0.0.1");
  await once(httpsServer, "listening");
  t.after(() => {
    httpsServer.closeAllConnections();
    return new Promise<void>((resolve) => httpsServer.close(() => resolve()));
  });
  const port = (httpsServer.address() as { port: number }).port;

  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  });

  const data = createTempData(t);
  const identity = relayIdentity(data);
  const wrongPin = "B".repeat(43);
  const secretAccessKey = "chrv2_super_secret_access_key_should_never_appear";

  const pinEvents: Array<{
    reason?: RelayV2ConnectingReason;
    detail?: RelayV2ConnectingDetail;
  }> = [];
  const pinClient = connectRelayV2({
    relayUrl: `https://127.0.0.1:${String(port)}`,
    identity,
    pin: wrongPin,
    accessKey: secretAccessKey,
    appVersion: "0.0.0-test",
    localPort: () => undefined,
    getPskCandidates: () => [],
    connecting: (reason, detail) => pinEvents.push({ reason, detail }),
    registered: () => {},
    stopped: () => {},
  });
  t.after(() => pinClient.close());

  await waitUntil(() => pinEvents.some((e) => e.detail?.errorCode === "tls-pin"));
  pinClient.close();

  const pinHit = pinEvents.find((e) => e.reason === "unreachable");
  assert.deepEqual(pinHit, { reason: "unreachable", detail: { errorCode: "tls-pin" } });
  assert.ok(warnings.some((line) => line.includes("[relay-v2]") && line.includes("tls-pin")));
  for (const line of warnings) {
    assert.ok(!line.includes(wrongPin), "pin must not be logged");
    assert.ok(!line.includes(secretAccessKey), "accessKey must not be logged");
  }

  // Without pin, self-signed certificate fails with tls-cert.
  const certEvents: Array<{
    reason?: RelayV2ConnectingReason;
    detail?: RelayV2ConnectingDetail;
  }> = [];
  const certClient = connectRelayV2({
    relayUrl: `https://127.0.0.1:${String(port)}`,
    identity,
    appVersion: "0.0.0-test",
    localPort: () => undefined,
    getPskCandidates: () => [],
    connecting: (reason, detail) => certEvents.push({ reason, detail }),
    registered: () => {},
    stopped: () => {},
  });
  t.after(() => certClient.close());

  await waitUntil(() => certEvents.some((e) => e.detail?.errorCode === "tls-cert"));
  certClient.close();
  assert.deepEqual(
    certEvents.find((e) => e.reason === "unreachable"),
    { reason: "unreachable", detail: { errorCode: "tls-cert" } },
  );
});

it("propagates refused and HTTP non-404 status codes while keeping 404 as unsupported-version", async (t) => {
  t.mock.method(console, "warn", () => {});
  const data = createTempData(t);
  const identity = relayIdentity(data);

  // 1) Closed loopback port -> refused.
  const probe = createNetServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const closedPort = (probe.address() as { port: number }).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));

  const refusedEvents: Array<{
    reason?: RelayV2ConnectingReason;
    detail?: RelayV2ConnectingDetail;
  }> = [];
  const refusedClient = connectRelayV2({
    relayUrl: `http://127.0.0.1:${String(closedPort)}`,
    identity,
    appVersion: "0.0.0-test",
    localPort: () => undefined,
    getPskCandidates: () => [],
    connecting: (reason, detail) => refusedEvents.push({ reason, detail }),
    registered: () => {},
    stopped: () => {},
  });
  t.after(() => refusedClient.close());

  await waitUntil(() => refusedEvents.some((e) => e.detail?.errorCode === "refused"));
  refusedClient.close();

  // 2) HTTP 502 -> http-status with httpStatus: 502; HTTP 404 -> stopped("unsupported-version").
  let statusCode = 502;
  const httpServer = createHttpServer((_req, res) => {
    res.writeHead(statusCode);
    res.end("error");
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  t.after(() => {
    httpServer.closeAllConnections();
    return new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });
  const httpPort = (httpServer.address() as { port: number }).port;

  const statusEvents: Array<{
    reason?: RelayV2ConnectingReason;
    detail?: RelayV2ConnectingDetail;
  }> = [];
  const statusClient = connectRelayV2({
    relayUrl: `http://127.0.0.1:${String(httpPort)}`,
    identity,
    appVersion: "0.0.0-test",
    localPort: () => undefined,
    getPskCandidates: () => [],
    connecting: (reason, detail) => statusEvents.push({ reason, detail }),
    registered: () => {},
    stopped: () => {},
  });
  t.after(() => statusClient.close());

  await waitUntil(() => statusEvents.some((e) => e.detail?.errorCode === "http-status"));
  statusClient.close();
  assert.deepEqual(
    statusEvents.find((e) => e.reason === "unreachable"),
    { reason: "unreachable", detail: { errorCode: "http-status", httpStatus: 502 } },
  );

  statusCode = 404;
  const stoppedReasons: RelayV2StopReason[] = [];
  const notFoundClient = connectRelayV2({
    relayUrl: `http://127.0.0.1:${String(httpPort)}`,
    identity,
    appVersion: "0.0.0-test",
    localPort: () => undefined,
    getPskCandidates: () => [],
    connecting: () => {},
    registered: () => {},
    stopped: (reason) => stoppedReasons.push(reason),
  });
  t.after(() => notFoundClient.close());

  await waitUntil(() => stoppedReasons.includes("unsupported-version"));
  notFoundClient.close();
});

it("locks timeout classification against terminate race, preserves it across retry, throttles logs, and clears on connect", async (t) => {
  let fakeNow = 1_000_000;
  t.mock.method(Date, "now", () => fakeNow);
  const warnings: string[] = [];
  t.mock.method(console, "warn", (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  });

  let allowRegister = false;
  let attempts = 0;
  const openSockets = new Set<import("node:stream").Duplex>();
  const httpServer = createHttpServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ protocol: 2, features: [] }));
  });
  const wss = new WebSocketServer({ noServer: true });
  httpServer.on("upgrade", (req, socket, head) => {
    attempts += 1;
    openSockets.add(socket);
    socket.once("close", () => openSockets.delete(socket));
    if (!allowRegister) {
      // Leave socket silent so challenge/upgrade handshake hits handshakeTimeoutMs.
      socket.on("error", () => {});
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.send(JSON.stringify({ type: "challenge", nonce: "n1" }));
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as { type?: string; hostId?: string };
        if (msg.type === "register") {
          ws.send(
            JSON.stringify({
              type: "registered",
              hostId: msg.hostId,
              heartbeatIntervalMs: 25_000,
            }),
          );
        }
      });
    });
  });
  httpServer.listen(0, "127.0.0.1");
  await once(httpServer, "listening");
  t.after(async () => {
    for (const socket of openSockets) socket.destroy();
    wss.close();
    httpServer.closeAllConnections();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });
  const port = (httpServer.address() as { port: number }).port;

  const data = createTempData(t);
  data.writeJson(
    "service.json",
    {
      host: "127.0.0.1",
      port: 4400,
      relayKind: "self-hosted",
      relayProtocol: "v2",
      relayV2Url: `http://127.0.0.1:${String(port)}`,
      relayEnabled: true,
      relayRegistrations: {},
    },
    { mode: 0o600 },
  );

  const states: WebRelayState[] = [];
  const dummyServer = createHttpServer();
  const relay = new RemoteRelay(data, true, dummyServer, new RequestTrust(undefined), undefined, {
    connectV2: (opts) =>
      connectRelayV2({
        ...opts,
        handshakeTimeoutMs: 60,
        connecting: (reason, detail) => {
          opts.connecting(reason, detail);
          states.push(relay.state);
        },
        registered: (info) => {
          opts.registered(info);
          states.push(relay.state);
        },
      }),
  });
  t.after(() => relay.close());
  relay.start();

  // Wait for 2 timed-out attempts within the 60s throttle window.
  await waitUntil(
    () =>
      attempts >= 2 &&
      states.filter((s) => s.status === "connecting" && s.reason === "unreachable").length >= 3,
  );

  // Every unreachable transition must remain "timeout" (never clobbered by ws.terminate() -> "network").
  const unreachableStates = states.filter(
    (s): s is Extract<WebRelayState, { status: "connecting" }> =>
      s.status === "connecting" && s.reason === "unreachable",
  );
  assert.ok(unreachableStates.length >= 3);
  for (const s of unreachableStates) {
    assert.equal(s.errorCode, "timeout");
    assert.equal(s.httpStatus, undefined);
  }
  // Throttled: duplicate failure within 60s logged only once.
  assert.equal(warnings.length, 1);
  assert.match(
    warnings[0]!,
    /\[relay-v2\] connection to http:\/\/127\.0\.0\.1:\d+ failed \(timeout/,
  );

  // Advance clock past 60s throttle -> next failure logs again, then allow registration -> clears errorCode.
  fakeNow += 61_000;
  const attemptsBefore = attempts;
  await waitUntil(() => attempts > attemptsBefore && warnings.length >= 2, 6_000);

  allowRegister = true;
  await waitUntil(() => relay.state.status === "connected", 6_000);
  assert.equal(relay.state.status, "connected");
  assert.equal("errorCode" in relay.state, false);
});
