import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import { PeerHostClient } from "../src/peer-host-client.ts";
import { peerRequestFailureMessage } from "../src/peer-request-error.ts";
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
    assert.equal(peerRequestFailureMessage(error, FALLBACK), `${FALLBACK} (EHOSTUNREACH)`);
  });

  it("surfaces EPERM as a recognized cause code", () => {
    const error = Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    assert.equal(peerRequestFailureMessage(error, FALLBACK), `${FALLBACK} (EPERM)`);
  });
});

describe("PeerHostClient.probe transport failures", () => {
  it("includes the socket cause code when the manifest probe cannot connect", async (t) => {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    server.close();
    await once(server, "close");
    const peer = new PeerHostClient(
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
    t.after(() => peer.close());
    await assert.rejects(
      () => peer.probe(),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Remote peer manifest unavailable \(ECONNREFUSED\)/);
        return true;
      },
    );
  });
});
