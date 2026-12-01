import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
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
  afterEach(() => {});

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
});
