import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ARTIFACTS_OPEN_LOCAL_METHOD, ARTIFACT_ERROR_CODES } from "@codexhost/shared-contracts";
import { createWebArtifacts, type ArtifactsHostClient } from "../src/artifacts/rpc.ts";
import type { RequestAuth } from "../src/auth.ts";
import { RpcRegistry } from "../src/transport.ts";

const ARTIFACT_ID = "art_01ARZ3NDEKTSV4RRFFQ69G5FAV";

function makeAuth(local: boolean): RequestAuth {
  return {
    credential: local ? "local" : "access-token-remote",
    local,
    release: () => undefined,
  };
}

describe("WebArtifacts codexhost/artifacts/openLocal security gate", () => {
  it("allows local callers (authenticated local and loopback --no-auth) to open on local host", async () => {
    const localCalls: Array<{ method: string; params: unknown }> = [];
    const peerCalls: Array<{ method: string; params: unknown }> = [];

    const localHost: ArtifactsHostClient = {
      request: (async (method: string, params: unknown) => {
        localCalls.push({ method, params });
        return {
          opened: true,
          mode: "open",
          source: "workspace",
          path: "/tmp/project/docs/review.docx",
        };
      }) as ArtifactsHostClient["request"],
    };
    const peerHost: ArtifactsHostClient = {
      request: (async (method: string, params: unknown) => {
        peerCalls.push({ method, params });
        return { opened: true, mode: "open", source: "materialized", path: "/remote/file" };
      }) as ArtifactsHostClient["request"],
    };

    const rpc = new RpcRegistry();
    const bridge = createWebArtifacts(
      localHost,
      { emit: () => undefined },
      { peerHost: (hostId) => (hostId === "remote-peer:peer-1" ? peerHost : undefined) },
    );
    bridge.register(rpc);

    try {
      const localRes = await rpc.dispatch(
        ARTIFACTS_OPEN_LOCAL_METHOD,
        { args: { artifactId: ARTIFACT_ID, mode: "reveal", hostId: "local" } },
        makeAuth(true),
        undefined,
        false,
        undefined,
        undefined,
        true,
      );
      assert.equal(localRes.ok, true);
      if (localRes.ok) {
        assert.deepEqual(localRes.value, {
          opened: true,
          mode: "open",
          source: "workspace",
          path: "/tmp/project/docs/review.docx",
        });
      }
      assert.deepEqual(localCalls, [
        {
          method: ARTIFACTS_OPEN_LOCAL_METHOD,
          params: { artifactId: ARTIFACT_ID, mode: "reveal" },
        },
      ]);

      // --no-auth over loopback is also local
      const loopbackRes = await rpc.dispatch(
        ARTIFACTS_OPEN_LOCAL_METHOD,
        { args: { artifactId: ARTIFACT_ID } },
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        true,
      );
      assert.equal(loopbackRes.ok, true);
      assert.equal(localCalls.length, 2);
      assert.equal(peerCalls.length, 0);
    } finally {
      bridge.close();
    }
  });

  it("blocks relay, remote-auth, non-loopback, and explicit remote peer hostId with ARTIFACT_LOCAL_OPEN_UNAVAILABLE without calling host", async () => {
    let localCallCount = 0;
    let peerCallCount = 0;

    const localHost: ArtifactsHostClient = {
      request: (async () => {
        localCallCount += 1;
        return { opened: true };
      }) as ArtifactsHostClient["request"],
    };
    const peerHost: ArtifactsHostClient = {
      request: (async () => {
        peerCallCount += 1;
        return { opened: true };
      }) as ArtifactsHostClient["request"],
    };

    const rpc = new RpcRegistry();
    const bridge = createWebArtifacts(
      localHost,
      { emit: () => undefined },
      { peerHost: (hostId) => (hostId === "remote-peer:peer-1" ? peerHost : undefined) },
    );
    bridge.register(rpc);

    try {
      // 1. Relay call (even if auth.local were true)
      const relayRes = await rpc.dispatch(
        ARTIFACTS_OPEN_LOCAL_METHOD,
        { args: { artifactId: ARTIFACT_ID } },
        makeAuth(true),
        undefined,
        true,
      );
      assert.equal(relayRes.ok, false);
      if (!relayRes.ok) {
        assert.equal(relayRes.error.code, ARTIFACT_ERROR_CODES.LOCAL_OPEN_UNAVAILABLE);
      }

      // 2. Remote authenticated client (auth.local === false)
      const remoteAuthRes = await rpc.dispatch(
        ARTIFACTS_OPEN_LOCAL_METHOD,
        { args: { artifactId: ARTIFACT_ID } },
        makeAuth(false),
        undefined,
        false,
      );
      assert.equal(remoteAuthRes.ok, false);
      if (!remoteAuthRes.ok) {
        assert.equal(remoteAuthRes.error.code, ARTIFACT_ERROR_CODES.LOCAL_OPEN_UNAVAILABLE);
      }

      // 3. --no-auth over non-loopback network socket
      const nonLoopbackRes = await rpc.dispatch(
        ARTIFACTS_OPEN_LOCAL_METHOD,
        { args: { artifactId: ARTIFACT_ID } },
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        false,
      );
      assert.equal(nonLoopbackRes.ok, false);
      if (!nonLoopbackRes.ok) {
        assert.equal(nonLoopbackRes.error.code, ARTIFACT_ERROR_CODES.LOCAL_OPEN_UNAVAILABLE);
      }

      // 4. Local caller explicitly targeting an online remote peer hostId
      const onlinePeerRes = await rpc.dispatch(
        ARTIFACTS_OPEN_LOCAL_METHOD,
        { args: { artifactId: ARTIFACT_ID, hostId: "remote-peer:peer-1" } },
        makeAuth(true),
        undefined,
        false,
      );
      assert.equal(onlinePeerRes.ok, false);
      if (!onlinePeerRes.ok) {
        assert.equal(onlinePeerRes.error.code, ARTIFACT_ERROR_CODES.LOCAL_OPEN_UNAVAILABLE);
      }

      // 5. Local caller explicitly targeting an offline remote peer hostId
      const offlinePeerRes = await rpc.dispatch(
        ARTIFACTS_OPEN_LOCAL_METHOD,
        { args: { artifactId: ARTIFACT_ID, hostId: "remote-peer:offline-peer" } },
        makeAuth(true),
        undefined,
        false,
      );
      assert.equal(offlinePeerRes.ok, false);
      if (!offlinePeerRes.ok) {
        assert.equal(offlinePeerRes.error.code, ARTIFACT_ERROR_CODES.LOCAL_OPEN_UNAVAILABLE);
      }

      assert.equal(localCallCount, 0);
      assert.equal(peerCallCount, 0);
    } finally {
      bridge.close();
    }
  });
});
