import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import {
  ACCOUNT_CONNECT_PAIR_HTTP_PATH,
  ACCOUNT_CONNECT_TICKET_AUD,
  AccountConnectJwksCache,
  createAccountConnectPairHandler,
  loadOrCreateAccountConnectIdentity,
  serveAccountConnectPairHttp,
  verifyAccountConnectTranscript,
  type AccountConnectPairResponse,
} from "../src/account-connect-pair.ts";
import { AccountDevicePairingService } from "../src/account-device-pairing.ts";
import {
  decryptPeerShareEnvelope,
  derivePairSessionKeys,
  generateEphemeralPairKeyPair,
} from "../src/device-pair-crypto.ts";
import { connectRelayV2 } from "../src/remote-relay-v2/client.ts";
import {
  decodeAccountPairPacket,
  encodeAccountPairPacket,
  PACKET_ACCOUNT_PAIR_ERROR,
  PACKET_ACCOUNT_PAIR_HELLO,
  PACKET_ACCOUNT_PAIR_OK,
} from "../src/remote-relay-v2/crypto.ts";
import { relayIdentity } from "../src/remote-relay/identity.ts";
import { DataDir } from "../src/store.ts";

function makeTempDir(prefix = "codexhost-direct-connect-"): {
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

function makeEd25519Key(kid: string) {
  const pair = generateKeyPairSync("ed25519");
  const pubJwk = pair.publicKey.export({ format: "jwk" }) as { x: string };
  return {
    kid,
    privateKey: pair.privateKey,
    publicKey: pair.publicKey,
    publicJwk: {
      kty: "OKP",
      crv: "Ed25519",
      alg: "EdDSA",
      use: "sig",
      kid,
      x: pubJwk.x,
    },
  };
}

function signTicket(
  key: ReturnType<typeof makeEd25519Key>,
  claims: Record<string, unknown>,
): string {
  const header = Buffer.from(
    JSON.stringify({ alg: "EdDSA", typ: "JWT", kid: key.kid }),
    "utf8",
  ).toString("base64url");
  const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
  const sig = sign(null, Buffer.from(`${header}.${payload}`, "utf8"), key.privateKey).toString(
    "base64url",
  );
  return `${header}.${payload}.${sig}`;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000, label = "cond"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe("Same-account direct connect (Relay v2 0x07/0x08/0x09 + LAN HTTP)", () => {
  it("persists a 0600 Ed25519 host identity and skips redundant directory writes across restarts", async () => {
    const tmp = makeTempDir();
    try {
      const id1 = loadOrCreateAccountConnectIdentity(tmp.data);
      const id2 = loadOrCreateAccountConnectIdentity(tmp.data);
      assert.equal(id1.publicKeyBase64Url, id2.publicKeyBase64Url);
      assert.match(id1.publicKeyBase64Url, /^[A-Za-z0-9_-]{43}$/);
      if (process.platform !== "win32") {
        const mode = statSync(tmp.data.path("account-connect-identity.pem")).mode & 0o777;
        assert.equal(mode, 0o600);
      }

      const heartbeats: Array<Record<string, unknown>> = [];
      let localName = "Office Mac";
      let relayUrl: string | undefined = "https://relay.self.example";
      let relayHostId: string | undefined = "abcdefghijklmnopqrstuvwx23";
      const relayPin = "P".repeat(43);

      const mockAccountClient = {
        serviceUrl: "https://account.chost.dev",
        status: () => ({
          configured: true,
          serviceUrl: "https://account.chost.dev",
          state: "signed-in" as const,
          user: { id: "user-1", displayName: "Alice", tier: "free" as const },
        }),
        currentAccessToken: () => "tok-1",
        fetchAuthorized: async (_path: string, init?: RequestInit) => {
          heartbeats.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(JSON.stringify({ serverTime: Date.now(), incomingRequests: [] }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        },
      };

      const makeService = () =>
        new AccountDevicePairingService({
          accountClient: mockAccountClient,
          data: tmp.data,
          localDeviceId: "desk-1",
          getLocalName: () => localName,
          getRelayHostId: () => relayHostId,
          getPrimaryRelayUrl: () => relayUrl,
          getRelayPin: () => relayPin,
          getDirectOrigin: () => "http://192.168.1.50:19191",
          getHostPublicKey: () => id1.publicKeyBase64Url,
          resolveSelfShare: async () => ({
            origin: "https://relay.self.example",
            token: "secret-psk-must-not-appear-in-d1",
            name: localName,
            relayV2: {
              relayUrl: "https://relay.self.example",
              hostId: "abcdefghijklmnopqrstuvwx23",
              pin: relayPin,
              trustDomain: "self-hosted",
            },
          }),
          introducePeer: async () => undefined,
          listPairedPeers: () => [],
        });

      const svc1 = makeService();
      svc1.start();
      await waitFor(() => heartbeats.length === 1, 2_000, "initial directory write");
      assert.equal(heartbeats[0]?.relayUrl, "https://relay.self.example");
      assert.equal(heartbeats[0]?.relayHostId, "abcdefghijklmnopqrstuvwx23");
      assert.equal(heartbeats[0]?.relayPin, relayPin);
      assert.equal(heartbeats[0]?.directOrigin, "http://192.168.1.50:19191");
      assert.equal(heartbeats[0]?.hostPublicKey, id1.publicKeyBase64Url);
      assert.equal(
        JSON.stringify(heartbeats[0]).includes("secret-psk-must-not-appear-in-d1"),
        false,
      );
      svc1.stop();

      // Restart with unchanged config -> 0 Cloudflare writes!
      const svc2 = makeService();
      svc2.start();
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(heartbeats.length, 1);

      // Rename triggers exactly 1 write
      localName = "Studio Mac";
      svc2.notifyLocalStateChanged();
      await waitFor(() => heartbeats.length === 2, 2_000, "rename directory write");
      assert.equal(heartbeats[1]?.name, "Studio Mac");
      svc2.stop();
    } finally {
      tmp.cleanup();
    }
  });

  it("completes Relay v2 0x07/0x08 direct connect end-to-end with self-hosted trustDomain and enforces all security checks", async () => {
    const tmp = makeTempDir();
    let nowMs = 1_766_600_000_000;
    const issuerKey1 = makeEd25519Key("kid-1");
    const issuerKey2 = makeEd25519Key("kid-2");
    let activeJwksKeys = [issuerKey1.publicJwk];
    let jwksFetches = 0;

    const jwksServer = createServer((req, res) => {
      if (req.url === "/.well-known/jwks.json") {
        jwksFetches += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ keys: activeJwksKeys }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => jwksServer.listen(0, "127.0.0.1", r));
    const jwksPort = (jwksServer.address() as { port: number }).port;
    const accountUrl = `http://127.0.0.1:${jwksPort}`;

    const hostConnectIdentity = loadOrCreateAccountConnectIdentity(tmp.data);
    const hostRelayId = relayIdentity(tmp.data);
    let autoPairEnabled = true;
    const selfHostedPin = "S".repeat(43);

    const handler = createAccountConnectPairHandler({
      accountServiceUrl: accountUrl,
      localDeviceId: "desk-mac-1",
      identity: hostConnectIdentity,
      getLocalAccountUserId: () => "user-alice",
      isAutoPairEnabled: () => autoPairEnabled,
      resolveSelfShare: async () => ({
        origin: "https://relay.myhome.example",
        token: "selfhosted-secret-psk-999",
        name: "Alice Mac Studio",
        relayV2: {
          relayUrl: "https://relay.myhome.example",
          hostId: hostRelayId.id,
          pin: selfHostedPin,
          trustDomain: "self-hosted",
        },
      }),
      now: () => nowMs,
    });

    // Transparent mock Relay v2 server (pure binary forwarder, zero account-pair knowledge!)
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((r) => wss.once("listening", r));
    const relayPort = (wss.address() as { port: number }).port;
    const relayWsOrigin = `http://127.0.0.1:${relayPort}`;

    let hostControlWs: WebSocket | undefined;
    const pendingClients = new Map<string, WebSocket>();
    let pairSeq = 0;

    wss.on("connection", (ws, req) => {
      const path = req.url ?? "";
      if (path === "/v2/host") {
        hostControlWs = ws;
        ws.send(JSON.stringify({ type: "challenge", nonce: "n-1" }));
        ws.on("message", (raw) => {
          const msg = JSON.parse(raw.toString()) as { type: string; hostId?: string };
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
        return;
      }

      const connectMatch = /^\/v2\/connect\/([^/]+)$/u.exec(path);
      if (connectMatch) {
        const pairToken = `pt-${++pairSeq}`;
        pendingClients.set(pairToken, ws);
        hostControlWs?.send(JSON.stringify({ type: "incoming", pairToken }));
        return;
      }

      const acceptMatch = /^\/v2\/accept\/([^/]+)\/([^/]+)$/u.exec(path);
      if (acceptMatch) {
        const pairToken = decodeURIComponent(acceptMatch[2]!);
        const clientWs = pendingClients.get(pairToken);
        pendingClients.delete(pairToken);
        if (!clientWs) {
          ws.close(4404);
          return;
        }
        clientWs.send(JSON.stringify({ type: "paired" }));
        ws.on("message", (data, isBinary) => {
          if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary });
        });
        clientWs.on("message", (data, isBinary) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(data, { binary: isBinary });
        });
        ws.on("close", (code, reason) => {
          if (clientWs.readyState === WebSocket.OPEN) clientWs.close(code, reason.toString());
        });
        clientWs.on("close", (code, reason) => {
          if (ws.readyState === WebSocket.OPEN) ws.close(code, reason.toString());
        });
      }
    });

    let registered = false;
    const relayClient = connectRelayV2({
      relayUrl: relayWsOrigin,
      identity: hostRelayId,
      appVersion: "0.62.1",
      localPort: () => 49999,
      getPskCandidates: () => ["selfhosted-secret-psk-999"],
      handleAccountPairHello: handler,
      enableStandby: false,
      connecting: () => {},
      registered: () => {
        registered = true;
      },
      stopped: () => {},
    });

    const knockOverRelay = (helloPayload: Record<string, unknown>) =>
      new Promise<{ packetType: number; body: AccountConnectPairResponse }>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${relayPort}/v2/connect/${hostRelayId.id}`);
        let replied = false;
        ws.on("message", (data, isBinary) => {
          if (!isBinary) {
            const msg = JSON.parse(data.toString()) as { type?: string };
            if (msg.type === "paired") {
              ws.send(encodeAccountPairPacket(PACKET_ACCOUNT_PAIR_HELLO, helloPayload), {
                binary: true,
              });
            }
            return;
          }
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
          const decoded = decodeAccountPairPacket(buf);
          replied = true;
          resolve({
            packetType: decoded.type,
            body: decoded.payload as AccountConnectPairResponse,
          });
        });
        ws.on("error", reject);
        ws.on("close", (code) => {
          if (!replied) reject(new Error(`Closed before reply: ${code}`));
        });
      });

    // Also spin up a LAN HTTP server for /api/account-connect-pair
    const lanServer = createServer(async (req, res) => {
      if (req.url === ACCOUNT_CONNECT_PAIR_HTTP_PATH) {
        await serveAccountConnectPairHttp(req, res, handler);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => lanServer.listen(0, "127.0.0.1", r));
    const lanPort = (lanServer.address() as { port: number }).port;
    const lanOrigin = `http://127.0.0.1:${lanPort}`;

    try {
      await waitFor(() => registered, 3_000, "relay registered");

      const iat = Math.floor(nowMs / 1000);
      const clientKeys = await generateEphemeralPairKeyPair();
      const validTicket = signTicket(issuerKey1, {
        iss: accountUrl,
        aud: ACCOUNT_CONNECT_TICKET_AUD,
        sub: "user-alice",
        sid: "sess-1",
        fromDid: "ios-alice-1",
        toDid: "desk-mac-1",
        jti: "ctk_0123456789abcdef",
        iat,
        exp: iat + 60,
      });

      // 1. Happy path over Relay v2 (0x07 -> 0x08)
      const okRelay = await knockOverRelay({
        v: 1,
        requestId: "req-relay-1",
        ticket: validTicket,
        fromDeviceId: "ios-alice-1",
        clientPubKey: clientKeys.publicKeyBase64Url,
        clientName: "Alice iPhone",
        clientPlatform: "ios",
      });
      assert.equal(okRelay.packetType, PACKET_ACCOUNT_PAIR_OK);
      assert.equal(okRelay.body.ok, true);
      if (!okRelay.body.ok) throw new Error("expected ok");
      assert.equal(okRelay.body.toDeviceId, "desk-mac-1");

      // Verify genuine hostSignature passes
      const sigFields = {
        requestId: "req-relay-1",
        toDeviceId: "desk-mac-1",
        fromDeviceId: "ios-alice-1",
        clientPubKey: clientKeys.publicKeyBase64Url,
        serverPubKey: okRelay.body.serverPubKey,
        ciphertext: okRelay.body.ciphertext,
      };
      assert.equal(
        verifyAccountConnectTranscript(
          hostConnectIdentity.publicKeyBase64Url,
          okRelay.body.hostSignature,
          sigFields,
        ),
        true,
      );

      // MITM forged signature (different Ed25519 key or tampered ciphertext) MUST fail verification
      const attackerKey = makeEd25519Key("attacker");
      assert.equal(
        verifyAccountConnectTranscript(
          attackerKey.publicJwk.x,
          okRelay.body.hostSignature,
          sigFields,
        ),
        false,
      );
      assert.equal(
        verifyAccountConnectTranscript(
          hostConnectIdentity.publicKeyBase64Url,
          okRelay.body.hostSignature,
          {
            ...sigFields,
            ciphertext: `${sigFields.ciphertext.slice(0, -1)}${sigFields.ciphertext.endsWith("A") ? "B" : "A"}`,
          },
        ),
        false,
      );

      // Decrypt PeerSharePayload and verify self-hosted trustDomain is strictly preserved
      const derived = await derivePairSessionKeys({
        ownPrivateKey: clientKeys.privateKey,
        peerPublicKeyBase64Url: okRelay.body.serverPubKey,
        requestId: "req-relay-1",
        fromDeviceId: "ios-alice-1",
        toDeviceId: "desk-mac-1",
      });
      const share = await decryptPeerShareEnvelope(derived.keyBtoA, okRelay.body.ciphertext, {
        requestId: "req-relay-1",
        fromDeviceId: "ios-alice-1",
        toDeviceId: "desk-mac-1",
        direction: "b2a",
      });
      assert.equal(share.token, "selfhosted-secret-psk-999");
      assert.equal(share.relayV2?.relayUrl, "https://relay.myhome.example");
      assert.equal(share.relayV2?.hostId, hostRelayId.id);
      assert.equal(share.relayV2?.pin, selfHostedPin);
      assert.equal(share.relayV2?.trustDomain, "self-hosted");

      // 2. Replaying the exact same jti within 2 minutes -> 0x09 replay
      const replayRes = await knockOverRelay({
        v: 1,
        requestId: "req-replay",
        ticket: validTicket,
        fromDeviceId: "ios-alice-1",
        clientPubKey: clientKeys.publicKeyBase64Url,
      });
      assert.equal(replayRes.packetType, PACKET_ACCOUNT_PAIR_ERROR);
      assert.equal(replayRes.body.ok, false);
      if (!replayRes.body.ok) assert.equal(replayRes.body.code, "replay");

      // 3. Wrong account (sub !== localAccountUserId) -> 0x09 account_mismatch
      const wrongAccountTicket = signTicket(issuerKey1, {
        iss: accountUrl,
        aud: ACCOUNT_CONNECT_TICKET_AUD,
        sub: "user-bob",
        fromDid: "ios-bob-1",
        toDid: "desk-mac-1",
        jti: "ctk_1111111111111111",
        iat,
        exp: iat + 60,
      });
      const wrongAcctRes = await knockOverRelay({
        v: 1,
        requestId: "req-wrong-acct",
        ticket: wrongAccountTicket,
        fromDeviceId: "ios-bob-1",
        clientPubKey: clientKeys.publicKeyBase64Url,
      });
      assert.equal(wrongAcctRes.packetType, PACKET_ACCOUNT_PAIR_ERROR);
      assert.equal(wrongAcctRes.body.ok, false);
      if (!wrongAcctRes.body.ok) assert.equal(wrongAcctRes.body.code, "account_mismatch");

      // 4. autoPair = false -> 0x09 rejected
      autoPairEnabled = false;
      const ticketWhileDisabled = signTicket(issuerKey1, {
        iss: accountUrl,
        aud: ACCOUNT_CONNECT_TICKET_AUD,
        sub: "user-alice",
        fromDid: "ios-alice-1",
        toDid: "desk-mac-1",
        jti: "ctk_2222222222222222",
        iat,
        exp: iat + 60,
      });
      const disabledRes = await knockOverRelay({
        v: 1,
        requestId: "req-disabled",
        ticket: ticketWhileDisabled,
        fromDeviceId: "ios-alice-1",
        clientPubKey: clientKeys.publicKeyBase64Url,
      });
      assert.equal(disabledRes.packetType, PACKET_ACCOUNT_PAIR_ERROR);
      assert.equal(disabledRes.body.ok, false);
      if (!disabledRes.body.ok) assert.equal(disabledRes.body.code, "rejected");
      autoPairEnabled = true;

      // 5. LAN HTTP POST /api/account-connect-pair + CORS preflight + unknown kid auto-JWKS refresh
      const optRes = await fetch(`${lanOrigin}${ACCOUNT_CONNECT_PAIR_HTTP_PATH}`, {
        method: "OPTIONS",
        headers: {
          origin: "https://app.chost.dev",
          "access-control-request-method": "POST",
          "access-control-request-private-network": "true",
        },
      });
      assert.equal(optRes.status, 204);
      assert.equal(optRes.headers.get("access-control-allow-origin"), "https://app.chost.dev");
      assert.equal(optRes.headers.get("access-control-allow-private-network"), "true");

      // Rotate JWKS to kid-2 and advance clock past 5s refresh cooldown
      activeJwksKeys = [issuerKey1.publicJwk, issuerKey2.publicJwk];
      nowMs += 6_000;
      const lanIat = Math.floor(nowMs / 1000);
      const lanTicket = signTicket(issuerKey2, {
        iss: accountUrl,
        aud: ACCOUNT_CONNECT_TICKET_AUD,
        sub: "user-alice",
        fromDid: "web-alice-1",
        toDid: "desk-mac-1",
        jti: "ctk_3333333333333333",
        iat: lanIat,
        exp: lanIat + 60,
      });
      const lanKeys = await generateEphemeralPairKeyPair();
      const lanRes = await fetch(`${lanOrigin}${ACCOUNT_CONNECT_PAIR_HTTP_PATH}`, {
        method: "POST",
        headers: {
          origin: "https://app.chost.dev",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          v: 1,
          requestId: "req-lan-1",
          ticket: lanTicket,
          fromDeviceId: "web-alice-1",
          clientPubKey: lanKeys.publicKeyBase64Url,
        }),
      });
      assert.equal(lanRes.status, 200);
      assert.equal(lanRes.headers.get("access-control-allow-origin"), "https://app.chost.dev");
      assert.equal(jwksFetches, 2, "Unknown kid triggers 1 automatic JWKS refresh");

      const lanJson = (await lanRes.json()) as AccountConnectPairResponse;
      assert.equal(lanJson.ok, true);
      if (!lanJson.ok) throw new Error("expected LAN ok");
      assert.equal(
        verifyAccountConnectTranscript(
          hostConnectIdentity.publicKeyBase64Url,
          lanJson.hostSignature,
          {
            requestId: "req-lan-1",
            toDeviceId: "desk-mac-1",
            fromDeviceId: "web-alice-1",
            clientPubKey: lanKeys.publicKeyBase64Url,
            serverPubKey: lanJson.serverPubKey,
            ciphertext: lanJson.ciphertext,
          },
        ),
        true,
      );
      const lanDerived = await derivePairSessionKeys({
        ownPrivateKey: lanKeys.privateKey,
        peerPublicKeyBase64Url: lanJson.serverPubKey,
        requestId: "req-lan-1",
        fromDeviceId: "web-alice-1",
        toDeviceId: "desk-mac-1",
      });
      const lanShare = await decryptPeerShareEnvelope(lanDerived.keyBtoA, lanJson.ciphertext, {
        requestId: "req-lan-1",
        fromDeviceId: "web-alice-1",
        toDeviceId: "desk-mac-1",
        direction: "b2a",
      });
      assert.equal(lanShare.token, "selfhosted-secret-psk-999");
    } finally {
      relayClient.close();
      wss.close();
      lanServer.closeAllConnections();
      await new Promise<void>((r) => lanServer.close(() => r()));
      jwksServer.closeAllConnections();
      await new Promise<void>((r) => jwksServer.close(() => r()));
      tmp.cleanup();
    }
  });

  it("enforces the 5s refresh cooldown after a cold-start JWKS fetch failure", async () => {
    let nowMs = 1_766_600_000_000;
    let fetches = 0;
    const key = makeEd25519Key("kid-cold");
    const cache = new AccountConnectJwksCache(
      "https://account.chost.dev/.well-known/jwks.json",
      async () => {
        fetches += 1;
        if (fetches === 1) {
          return new Response("upstream error", { status: 503 });
        }
        return new Response(JSON.stringify({ keys: [key.publicJwk] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      () => nowMs,
    );

    assert.equal(await cache.getPublicKey("kid-cold"), null);
    assert.equal(fetches, 1);

    nowMs += 4_999;
    assert.equal(await cache.getPublicKey("kid-cold"), null);
    assert.equal(fetches, 1);

    nowMs += 1;
    assert.notEqual(await cache.getPublicKey("kid-cold"), null);
    assert.equal(fetches, 2);
  });
});
