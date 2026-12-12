import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { describe, it } from "node:test";
import { PeerHostClient } from "../src/peer-host-client.ts";
import { peerRequestError, peerRequestFailureMessage } from "../src/peer-request-error.ts";
import { RpcError } from "../src/transport.ts";

const FALLBACK = "Remote peer manifest unavailable";

function withPlatform<T>(platform: NodeJS.Platform, run: () => T): T {
  const original = process.platform;
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
  try {
    return run();
  } finally {
    Object.defineProperty(process, "platform", { value: original, configurable: true });
  }
}

describe("peerRequestFailureMessage", () => {
  it("keeps the fallback for errors without a recognizable cause code", () => {
    assert.equal(peerRequestFailureMessage(new Error("boom"), FALLBACK), FALLBACK);
    assert.equal(peerRequestFailureMessage(undefined, FALLBACK), FALLBACK);
  });

  it("surfaces a nested cause code", () => {
    const error = new TypeError("fetch failed", {
      cause: Object.assign(new Error("x"), { code: "EAI_AGAIN" }),
    });
    assert.equal(peerRequestFailureMessage(error, FALLBACK), `${FALLBACK} (EAI_AGAIN)`);
  });

  it("adds the macOS Local Network hint on darwin for blocked-looking failures", () => {
    const error = new TypeError("fetch failed", {
      cause: Object.assign(new Error("x"), { code: "EHOSTUNREACH" }),
    });
    assert.match(
      withPlatform("darwin", () => peerRequestFailureMessage(error, FALLBACK)),
      /Local Network/,
    );
  });

  it("omits the macOS hint for unrelated codes and platforms", () => {
    const refused = new TypeError("fetch failed", {
      cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }),
    });
    assert.equal(
      withPlatform("darwin", () => peerRequestFailureMessage(refused, FALLBACK)),
      `${FALLBACK} (ECONNREFUSED)`,
    );
    const unreachable = new TypeError("fetch failed", {
      cause: Object.assign(new Error("x"), { code: "EHOSTUNREACH" }),
    });
    assert.equal(
      withPlatform("linux", () => peerRequestFailureMessage(unreachable, FALLBACK)),
      `${FALLBACK} (EHOSTUNREACH)`,
    );
  });

  it("reads a recorded cause code from an RpcError payload", () => {
    const error = new RpcError("remote/offline", "Remote peer is unreachable", {
      errorType: "TypeError",
      causeCode: "ENETUNREACH",
    });
    assert.match(
      withPlatform("darwin", () => peerRequestFailureMessage(error, FALLBACK)),
      /\(ENETUNREACH; if this peer/,
    );
  });

  it("reads a cause code from a Node dual-stack AggregateError", () => {
    const error = new AggregateError(
      [Object.assign(new Error("first"), { code: "EHOSTUNREACH" })],
      "fetch failed",
    );
    assert.equal(
      withPlatform("linux", () => peerRequestFailureMessage(error, FALLBACK)),
      `${FALLBACK} (EHOSTUNREACH)`,
    );
  });

  it("surfaces EPERM as a recognized cause code", () => {
    const error = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    assert.equal(peerRequestFailureMessage(error, FALLBACK), `${FALLBACK} (EPERM)`);
  });
});

describe("peerRequestError", () => {
  it("appends recognized causeCode to remote/request-failed messages without leaking raw error text", () => {
    const reset = peerRequestError(
      Object.assign(new Error("socket hang up secret-token"), { code: "ECONNRESET" }),
    );
    assert.equal(reset.code, "remote/request-failed");
    assert.equal(reset.message, "Remote peer request failed (ECONNRESET)");
    assert.deepEqual(reset.details, { errorType: "Error", causeCode: "ECONNRESET" });

    const unknown = peerRequestError(new Error("internal path /secret/token"));
    assert.equal(unknown.code, "remote/request-failed");
    assert.equal(unknown.message, "Remote peer request failed");
    assert.deepEqual(unknown.details, { errorType: "Error" });

    const timeout = peerRequestError(
      Object.assign(new Error("Proxy CONNECT timed out"), { code: "ETIMEDOUT" }),
    );
    assert.equal(timeout.code, "remote/timeout");
    assert.equal(timeout.message, "Remote peer request timed out");
    assert.deepEqual(timeout.details, { errorType: "Error", causeCode: "ETIMEDOUT" });
  });
});

describe("PeerHostClient.probe transport failures", () => {
  function probeAgainst(server: Server): PeerHostClient {
    const port = (server.address() as { port: number }).port;
    return new PeerHostClient(
      {
        peerId: "peer-1",
        name: "Peer 1",
        origin: `http://127.0.0.1:${port}`,
        token: "peer-secret",
        enabled: true,
        createdAt: "now",
        updatedAt: "now",
      },
      () => {},
      { allowLoopback: true },
    );
  }

  async function listen(server: Server): Promise<void> {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
  }

  async function assertProbeFailsWith(peer: PeerHostClient, expected: RegExp): Promise<void> {
    await assert.rejects(
      () => peer.probe(),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, expected);
        return true;
      },
    );
  }

  it("includes the socket cause code when the manifest probe cannot connect", async (t) => {
    const server = createServer();
    await listen(server);
    const peer = probeAgainst(server);
    server.close();
    await once(server, "close");
    t.after(() => peer.close());
    await assertProbeFailsWith(peer, /Remote peer manifest unavailable \(ECONNREFUSED\)/);
  });

  it("keeps the cause code when the manifest response is truncated mid-body", async (t) => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"nodeId":"');
      setTimeout(() => res.socket?.destroy(), 30);
    });
    await listen(server);
    t.after(() => server.close());
    const peer = probeAgainst(server);
    t.after(() => peer.close());
    // `aborted` fires before `error`; the recorded socket cause must survive that ordering. The
    // exact code varies by platform (ECONNRESET / EPIPE), so assert that one is surfaced at all.
    await assertProbeFailsWith(peer, /Remote peer manifest unavailable \([A-Z0-9_]+\)$/);
  });

  it("reports a deadline hit as ETIMEDOUT instead of a bare fallback", async (t) => {
    const server = createServer(() => {});
    await listen(server);
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const peer = probeAgainst(server);
    t.after(() => peer.close());
    await assertProbeFailsWith(peer, /Remote peer manifest unavailable \(ETIMEDOUT\)/);
  });
});
