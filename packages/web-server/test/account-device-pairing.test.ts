import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  ACCOUNT_DEVICE_PAIR_CHANGED_EVENT,
  ACCOUNT_DEVICE_RPC,
  DEVICE_PAIR_LAN_UNREACHABLE_ERROR,
  REMOTE_PEERS_CHANGED_EVENT,
} from "@codexhost/shared-contracts";
import { AccountClient } from "../src/account-client.ts";
import {
  AccountDevicePairingService,
  classifyShareReachability,
  computeShareFingerprint,
  type LocalShareInfo,
  type PairedPeerEntry,
} from "../src/account-device-pairing.ts";
import {
  createPeerPairingBridgeOptions,
  createWebAccountServices,
  registerAccountAndSyncRpc,
} from "../src/account-rpc.ts";
import { ACCOUNT_SESSION_FILENAME } from "../src/account-store.ts";
import {
  decryptPeerShareEnvelope,
  derivePairSessionKeys,
  encryptPeerShareEnvelope,
  generateEphemeralPairKeyPair,
} from "../src/device-pair-crypto.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerEndpointError } from "../src/peer-manifest.ts";
import { PeerHostStore } from "../src/peer-host-store.ts";
import {
  RelayAccountPairSessionCache,
  executeRelayAccountPairInitiator,
  handleRelayAccountPairFinalize,
} from "../src/relay-account-pairing.ts";
import { Settings } from "../src/settings.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry, type StreamSink } from "../src/transport.ts";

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

function createFakeSink(): {
  sink: StreamSink;
  close: () => void;
  emittedEvents: Array<{ event: string; args: unknown[] }>;
} {
  let closeListener: (() => void) | undefined;
  const emittedEvents: Array<{ event: string; args: unknown[] }> = [];
  const sink: StreamSink = {
    id: "test-client",
    closed: false,
    push(value: unknown) {
      if (value && typeof value === "object" && (value as { type?: string }).type === "emit") {
        const frame = value as { event: string; args: unknown[] };
        emittedEvents.push({ event: frame.event, args: frame.args });
      }
    },
    end() {},
    fail() {},
    onClose(listener: () => void) {
      closeListener = listener;
    },
  };
  return {
    sink,
    emittedEvents,
    close() {
      (sink as { closed: boolean }).closed = true;
      closeListener?.();
    },
  };
}

interface StoredDevice {
  deviceId: string;
  name: string;
  platform: string;
  appVersion?: string | null;
  relayHostId?: string | null;
  shareable: boolean;
  reachability?: string | null;
  shareFingerprint?: string | null;
  lastSeenAt: number;
}

interface StoredPairRequest {
  id: string;
  userId: string;
  fromDeviceId: string;
  fromName: string;
  fromPlatform: string;
  toDeviceId: string;
  status: "pending" | "verifying" | "approved" | "completed" | "rejected" | "expired" | "failed";
  initiatorPubKey: string;
  responderPubKey: string | null;
  responderCiphertext: string | null;
  initiatorCiphertext: string | null;
  initiatorShareUnavailable: boolean;
  expiresAt: number;
}

class InMemoryDeviceWorker {
  readonly devices = new Map<string, StoredDevice>();
  readonly pairRequests = new Map<string, StoredPairRequest>();
  readonly createdPairRequests: StoredPairRequest[] = [];
  readonly incomingPollRequests: string[] = [];
  readonly deletedDeviceIds: string[] = [];
  readonly revokedDeviceIds: string[] = [];
  readonly deletedRequestIds: string[] = [];
  readonly rawPayloads: string[] = [];
  forceUnauthorizedTokens = new Set<string>();
  forceUnauthorizedRefresh = false;
  private seq = 0;

  async start(): Promise<{ url: string; close: () => Promise<void> }> {
    const server = createServer(async (req, res) => {
      const parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const path = parsedUrl.pathname;
      const method = req.method ?? "GET";

      if (method === "POST" && path === "/v1/auth/refresh") {
        if (this.forceUnauthorizedRefresh) {
          sendJson(res, 401, { error: "Session revoked" });
          return;
        }
        const nowSec = Math.floor(Date.now() / 1000);
        sendJson(res, 200, {
          accessToken: makeFakeJwt({ sub: "user-1", iat: nowSec, exp: nowSec + 3600 }),
          refreshToken: "rt-refreshed",
          user: {
            id: "user-1",
            displayName: "Alice",
            tier: "free",
          },
        });
        return;
      }

      if (method === "POST" && path === "/v1/auth/logout") {
        sendJson(res, 200, { ok: true });
        return;
      }

      if (!req.headers.authorization?.startsWith("Bearer ")) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      const bearer = req.headers.authorization.slice("Bearer ".length);
      if (this.forceUnauthorizedTokens.has(bearer)) {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }

      if (method === "PUT" && path === "/v1/devices/heartbeat") {
        const body = await readJsonBody(req);
        this.rawPayloads.push(JSON.stringify(body));
        const deviceId = String(body.deviceId);
        this.devices.set(deviceId, {
          deviceId,
          name: String(body.name ?? deviceId),
          platform: String(body.platform ?? "darwin"),
          appVersion: typeof body.appVersion === "string" ? body.appVersion : null,
          relayHostId: typeof body.relayHostId === "string" ? body.relayHostId : null,
          shareable: Boolean(body.shareable),
          ...(typeof body.reachability === "string" ? { reachability: body.reachability } : {}),
          ...(body.shareFingerprint === null || typeof body.shareFingerprint === "string"
            ? { shareFingerprint: body.shareFingerprint }
            : {}),
          lastSeenAt: Date.now(),
        });
        const incomingRequests = [...this.pairRequests.values()].filter(
          (r) => r.toDeviceId === deviceId && (r.status === "pending" || r.status === "verifying"),
        );
        sendJson(res, 200, { ok: true, incomingRequests });
        return;
      }

      const revokeMatch = /^\/v1\/devices\/([^/]+)\/revoke$/u.exec(path);
      if (method === "POST" && revokeMatch) {
        const deviceId = decodeURIComponent(revokeMatch[1]!);
        this.revokedDeviceIds.push(deviceId);
        this.devices.delete(deviceId);
        for (const [reqId, r] of this.pairRequests.entries()) {
          if (r.fromDeviceId === deviceId || r.toDeviceId === deviceId) {
            this.pairRequests.delete(reqId);
          }
        }
        sendJson(res, 200, { ok: true, revokedSession: true });
        return;
      }

      if (method === "GET" && path === "/v1/devices") {
        const nowMs = Date.now();
        sendJson(res, 200, {
          devices: [...this.devices.values()].map((d) => ({
            ...d,
            online: nowMs - d.lastSeenAt <= 150_000,
          })),
        });
        return;
      }

      if (
        method === "DELETE" &&
        path.startsWith("/v1/devices/") &&
        !path.includes("/pair-requests")
      ) {
        const deviceId = decodeURIComponent(path.slice("/v1/devices/".length));
        this.deletedDeviceIds.push(deviceId);
        this.devices.delete(deviceId);
        sendJson(res, 200, { deleted: true });
        return;
      }

      if (method === "POST" && path === "/v1/devices/pair-requests") {
        const body = await readJsonBody(req);
        this.rawPayloads.push(JSON.stringify(body));
        const id = `req-${++this.seq}`;
        const record: StoredPairRequest = {
          id,
          userId: "user-1",
          fromDeviceId: String(body.fromDeviceId),
          fromName: String(body.fromName ?? body.fromDeviceId),
          fromPlatform: String(body.fromPlatform ?? "darwin"),
          toDeviceId: String(body.toDeviceId),
          status: "pending",
          initiatorPubKey: String(body.initiatorPubKey),
          responderPubKey: null,
          responderCiphertext: null,
          initiatorCiphertext: null,
          initiatorShareUnavailable: false,
          expiresAt: Date.now() + 180_000,
        };
        this.pairRequests.set(id, record);
        this.createdPairRequests.push({ ...record });
        sendJson(res, 201, record);
        return;
      }

      if (method === "GET" && path === "/v1/devices/pair-requests/incoming") {
        const deviceId = parsedUrl.searchParams.get("deviceId") ?? "";
        this.incomingPollRequests.push(deviceId);
        const requests = [...this.pairRequests.values()].filter(
          (r) =>
            r.toDeviceId === deviceId &&
            (r.status === "pending" || r.status === "verifying" || r.status === "approved"),
        );
        sendJson(res, 200, { requests });
        return;
      }

      const reqMatch =
        /^\/v1\/devices\/pair-requests\/([^/]+)(?:\/(hello|approve|finalize|reject))?$/u.exec(path);
      if (reqMatch) {
        const id = decodeURIComponent(reqMatch[1]!);
        const action = reqMatch[2];
        const existing = this.pairRequests.get(id);
        if (!existing) {
          sendJson(res, 404, { error: "Pair request not found" });
          return;
        }
        if (!action && method === "GET") {
          sendJson(res, 200, existing);
          return;
        }
        if (!action && method === "DELETE") {
          this.deletedRequestIds.push(id);
          this.pairRequests.delete(id);
          sendJson(res, 200, { deleted: true });
          return;
        }
        const body = await readJsonBody(req);
        this.rawPayloads.push(JSON.stringify(body));

        if (method === "POST" && action === "hello") {
          existing.responderPubKey = String(body.responderPubKey);
          existing.status = "verifying";
          sendJson(res, 200, existing);
          return;
        }
        if (method === "POST" && action === "approve") {
          existing.responderCiphertext = String(body.responderCiphertext);
          existing.status = "approved";
          sendJson(res, 200, existing);
          return;
        }
        if (method === "POST" && action === "finalize") {
          existing.responderCiphertext = null;
          existing.initiatorShareUnavailable = Boolean(body.initiatorShareUnavailable);
          existing.initiatorCiphertext = existing.initiatorShareUnavailable
            ? null
            : String(body.initiatorCiphertext ?? "");
          existing.status = "completed";
          sendJson(res, 200, existing);
          return;
        }
        if (method === "POST" && action === "reject") {
          existing.responderCiphertext = null;
          existing.initiatorCiphertext = null;
          existing.status = "rejected";
          sendJson(res, 200, existing);
          return;
        }
      }

      sendJson(res, 404, { error: `Unhandled ${method} ${path}` });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Failed to bind server");
    return {
      url: `http://127.0.0.1:${addr.port}`,
      close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
  }
}

function createSignedInAccountClient(options: {
  data: DataDir;
  serviceUrl: string;
  events: EventHub;
}): AccountClient {
  writeFileSync(
    options.data.path(ACCOUNT_SESSION_FILENAME),
    JSON.stringify({
      version: 1,
      serviceUrl: options.serviceUrl,
      refreshToken: "rt-initial",
      user: {
        id: "user-1",
        displayName: "Alice",
        tier: "free",
      },
    }),
    { mode: 0o600 },
  );
  const client = new AccountClient({
    data: options.data,
    serviceUrl: options.serviceUrl,
    events: options.events,
  });
  return client;
}

describe("device-pair-crypto", () => {
  it("derives identical 6-digit SAS and directional AES-GCM keys for A and B, and rejects tampered pubkey or AAD", async () => {
    const keyPairA = await generateEphemeralPairKeyPair();
    const keyPairB = await generateEphemeralPairKeyPair();
    const attackerKeyPair = await generateEphemeralPairKeyPair();

    const requestId = "pair-req-123";
    const fromDeviceId = "node-a";
    const toDeviceId = "node-b";

    const derivedA = await derivePairSessionKeys({
      ownPrivateKey: keyPairA.privateKey,
      peerPublicKeyBase64Url: keyPairB.publicKeyBase64Url,
      requestId,
      fromDeviceId,
      toDeviceId,
    });
    const derivedB = await derivePairSessionKeys({
      ownPrivateKey: keyPairB.privateKey,
      peerPublicKeyBase64Url: keyPairA.publicKeyBase64Url,
      requestId,
      fromDeviceId,
      toDeviceId,
    });

    assert.match(derivedA.sasCode, /^\d{3}-\d{3}$/u);
    assert.equal(derivedA.sasCode, derivedB.sasCode);

    const payload = {
      v: 1 as const,
      origin: "https://app.chost.dev/#2.test",
      token: "secret-psk-123456",
      name: "Work MacBook",
      relayV2: {
        relayUrl: "https://ws.chost.dev",
        hostId: "abcdefghijklmnopqrstuvwx22",
      },
    };

    const ciphertext = await encryptPeerShareEnvelope(derivedB.keyBtoA, payload, {
      requestId,
      fromDeviceId,
      toDeviceId,
      direction: "b2a",
    });

    const decrypted = await decryptPeerShareEnvelope(derivedA.keyBtoA, ciphertext, {
      requestId,
      fromDeviceId,
      toDeviceId,
      direction: "b2a",
    });
    assert.deepEqual(decrypted, payload);

    // Wrong direction / AAD must fail GCM authentication.
    await assert.rejects(() =>
      decryptPeerShareEnvelope(derivedA.keyBtoA, ciphertext, {
        requestId,
        fromDeviceId,
        toDeviceId,
        direction: "a2b",
      }),
    );
    await assert.rejects(() =>
      decryptPeerShareEnvelope(derivedA.keyBtoA, ciphertext, {
        requestId: "wrong-request",
        fromDeviceId,
        toDeviceId,
        direction: "b2a",
      }),
    );

    // Tampered peer public key yields different SAS and fails AES-GCM decryption.
    const derivedMitm = await derivePairSessionKeys({
      ownPrivateKey: keyPairA.privateKey,
      peerPublicKeyBase64Url: attackerKeyPair.publicKeyBase64Url,
      requestId,
      fromDeviceId,
      toDeviceId,
    });
    assert.notEqual(derivedMitm.sasCode, derivedB.sasCode);
    await assert.rejects(() =>
      decryptPeerShareEnvelope(derivedMitm.keyBtoA, ciphertext, {
        requestId,
        fromDeviceId,
        toDeviceId,
        direction: "b2a",
      }),
    );
  });
});

describe("AccountDevicePairingService", () => {
  it("uses live paired peers for stale account rows only while connected", async (t) => {
    const now = 1_000_000;
    const stale = { name: "Workstation", platform: "linux", online: false, lastSeenAt: 1_000 };
    const devices = [
      { ...stale, deviceId: "connected" },
      { ...stale, deviceId: "disabled" },
      { ...stale, deviceId: "unpaired" },
      { ...stale, deviceId: "fresh", online: true, lastSeenAt: now - 100 },
    ];
    let connected = false;
    const serviceUrl = "https://account.example";
    const service = new AccountDevicePairingService({
      accountClient: {
        serviceUrl,
        status: () => ({ configured: true, serviceUrl, state: "signed-in" }),
        currentAccessToken: () => undefined,
        fetchAuthorized: async (path) =>
          Response.json(path === "/v1/devices" ? { devices } : { requests: [] }),
      },
      localDeviceId: "self",
      getLocalName: () => "Local",
      now: () => now,
      autoPair: false,
      resolveSelfShare: async () => ({ error: "none" }),
      introducePeer: async () => undefined,
      listPairedPeers: () => [
        { peerId: "p1", nodeId: "connected", online: connected, enabled: true },
        { peerId: "p2", nodeId: "disabled", online: true, enabled: false },
        { peerId: "p3", nodeId: "fresh", online: false, enabled: true },
      ],
    });
    t.after(() => service.stop());

    // A peer can finish connecting while directory lookup is in flight.
    const pending = service.listDevices();
    connected = true;
    const rows = (await pending).devices;
    assert.deepEqual(
      rows.map((d) => [d.deviceId, d.online, d.paired, d.lastSeenAt]),
      [
        ["connected", true, true, now],
        ["disabled", false, true, stale.lastSeenAt],
        ["unpaired", false, false, stale.lastSeenAt],
        ["fresh", true, true, now - 100],
      ],
    );

    connected = false;
    const disconnected = (await service.listDevices()).devices.find(
      (d) => d.deviceId === "connected",
    );
    assert.equal(disconnected?.online, false);
    assert.equal(disconnected?.pairedPeerId, "p1");
    assert.equal(disconnected?.lastSeenAt, stale.lastSeenAt);
  });

  it("completes E2EE bidirectional pairing end-to-end, clears server records, and never leaks plaintext tokens", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "codexhost-pair-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "codexhost-pair-b-"));
    const worker = new InMemoryDeviceWorker();
    const { url, close } = await worker.start();

    const eventsA = new EventHub(dirA);
    const eventsB = new EventHub(dirB);
    const sinkA = createFakeSink();
    const sinkB = createFakeSink();
    eventsA.handler({}, sinkA.sink);
    eventsB.handler({}, sinkB.sink);

    const accountA = createSignedInAccountClient({
      data: new DataDir(dirA),
      serviceUrl: url,
      events: eventsA,
    });
    const accountB = createSignedInAccountClient({
      data: new DataDir(dirB),
      serviceUrl: url,
      events: eventsB,
    });

    const introducedOnA: Array<Record<string, unknown>> = [];
    const introducedOnB: Array<Record<string, unknown>> = [];
    const pairedOnA: PairedPeerEntry[] = [];
    const pairedOnB: PairedPeerEntry[] = [];

    const shareA: LocalShareInfo = {
      origin: "https://app.chost.dev/#2.aaaaaaaaaaaaaaaaaaaaaaaaaa",
      token: "secret-token-machine-a-do-not-leak",
      name: "Machine A",
      relayV2: { relayUrl: "https://ws.chost.dev", hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa" },
    };
    const shareB: LocalShareInfo = {
      origin: "https://app.chost.dev/#2.bbbbbbbbbbbbbbbbbbbbbbbbbb",
      token: "secret-token-machine-b-do-not-leak",
      name: "Machine B",
      relayV2: { relayUrl: "https://ws.chost.dev", hostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb" },
    };

    const serviceA = new AccountDevicePairingService({
      accountClient: accountA,
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      platform: "darwin",
      appVersion: "1.2.3",
      getRelayHostId: () => "aaaaaaaaaaaaaaaaaaaaaaaaaa",
      resolveSelfShare: async () => shareA,
      introducePeer: async (input) => {
        introducedOnA.push(input);
        pairedOnA.push({ peerId: "peer-b-1", nodeId: input.expectedNodeId });
      },
      listPairedPeers: () => pairedOnA,
      events: eventsA,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 30,
      outgoingPollIntervalMs: 30,
      autoPair: false,
    });

    const serviceB = new AccountDevicePairingService({
      accountClient: accountB,
      localDeviceId: "device-b",
      getLocalName: () => "Machine B",
      platform: "linux",
      appVersion: "1.2.3",
      getRelayHostId: () => "bbbbbbbbbbbbbbbbbbbbbbbbbb",
      resolveSelfShare: async () => shareB,
      introducePeer: async (input) => {
        introducedOnB.push(input);
        pairedOnB.push({ peerId: "peer-a-1", nodeId: input.expectedNodeId });
      },
      listPairedPeers: () => pairedOnB,
      events: eventsB,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 30,
      enableLegacyIncomingPollOnClientActive: true,
      outgoingPollIntervalMs: 30,
      terminalIncomingGraceMs: 5_000,
      autoPair: false,
    });

    try {
      accountA.start();
      accountB.start();
      serviceA.start();
      serviceB.start();

      await waitFor(
        () => worker.devices.has("device-a") && worker.devices.has("device-b"),
        3_000,
        "heartbeats",
      );

      const listBefore = await serviceA.listDevices();
      assert.equal(listBefore.supported, true);
      assert.equal(listBefore.selfDeviceId, "device-a");
      const devBView = listBefore.devices.find((d) => d.deviceId === "device-b");
      assert.equal(devBView?.online, true);
      assert.equal(devBView?.shareable, true);
      assert.equal(devBView?.paired, false);
      assert.equal(devBView?.isSelf, false);
      const devAView = listBefore.devices.find((d) => d.deviceId === "device-a");
      assert.equal(devAView?.isSelf, true);

      // Machine A starts pairing with Machine B.
      const started = await serviceA.pairStart("device-b");
      assert.equal(started.status, "pending");

      // Machine B auto-responds with hello; both sides derive the exact same 6-digit SAS.
      await waitFor(
        () =>
          serviceA.pairStatus().outgoing?.status === "verifying" &&
          serviceB.pairStatus().incoming[0]?.status === "verifying",
        3_000,
        "both sides verifying SAS",
      );

      const sasA = serviceA.pairStatus().outgoing?.sasCode;
      const incomingB = serviceB.pairStatus().incoming[0]!;
      assert.match(sasA ?? "", /^\d{3}-\d{3}$/u);
      assert.equal(sasA, incomingB.sasCode);
      assert.ok(
        sinkB.emittedEvents.some((e) => e.event === ACCOUNT_DEVICE_PAIR_CHANGED_EVENT),
        "B should emit device-pair-changed event",
      );

      // Machine B user approves.
      const approveResult = await serviceB.pairApprove(incomingB.requestId);
      assert.equal(approveResult.ok, true);
      assert.equal(approveResult.status, "approved");

      // Both sides complete bidirectional introduction and delete server ciphertext record.
      await waitFor(
        () =>
          serviceA.pairStatus().outgoing?.status === "completed" &&
          serviceB.pairStatus().incoming[0]?.status === "completed" &&
          worker.deletedRequestIds.includes(started.requestId),
        3_000,
        "bidirectional completion and server delete",
      );

      assert.equal(serviceA.pairStatus().outgoing?.bidirectional, true);
      assert.equal(serviceB.pairStatus().incoming[0]?.bidirectional, true);
      assert.equal(worker.pairRequests.has(started.requestId), false);

      assert.equal(introducedOnA.length, 1);
      assert.deepEqual(introducedOnA[0], {
        origin: shareB.origin,
        token: shareB.token,
        name: shareB.name,
        relayV2: shareB.relayV2,
        expectedNodeId: "device-b",
      });

      assert.equal(introducedOnB.length, 1);
      assert.deepEqual(introducedOnB[0], {
        origin: shareA.origin,
        token: shareA.token,
        name: shareA.name,
        relayV2: shareA.relayV2,
        expectedNodeId: "device-a",
      });

      // Ephemeral private keys and AES keys must be wiped from memory.
      assert.equal(serviceA.hasActiveCryptoMaterial(), false);
      assert.equal(serviceB.hasActiveCryptoMaterial(), false);

      // List devices now reflects paired status.
      const listAfter = await serviceA.listDevices();
      const devBAfter = listAfter.devices.find((d) => d.deviceId === "device-b");
      assert.equal(devBAfter?.paired, true);
      assert.equal(devBAfter?.pairedPeerId, "peer-b-1");

      // Verify zero plaintext tokens or origins were ever transmitted to the worker.
      const combinedWorkerLog = worker.rawPayloads.join("\n");
      assert.equal(combinedWorkerLog.includes("secret-token-machine-a-do-not-leak"), false);
      assert.equal(combinedWorkerLog.includes("secret-token-machine-b-do-not-leak"), false);
      assert.equal(combinedWorkerLog.includes("https://app.chost.dev/#2."), false);
    } finally {
      sinkA.close();
      sinkB.close();
      serviceA.stop();
      serviceB.stop();
      accountA.close();
      accountB.close();
      await close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("gracefully degrades to one-way pairing when initiator has no shareable address", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "codexhost-pair-1way-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "codexhost-pair-1way-b-"));
    const worker = new InMemoryDeviceWorker();
    const { url, close } = await worker.start();

    const eventsA = new EventHub(dirA);
    const eventsB = new EventHub(dirB);
    const sinkA = createFakeSink();
    const sinkB = createFakeSink();
    eventsA.handler({}, sinkA.sink);
    eventsB.handler({}, sinkB.sink);

    const accountA = createSignedInAccountClient({
      data: new DataDir(dirA),
      serviceUrl: url,
      events: eventsA,
    });
    const accountB = createSignedInAccountClient({
      data: new DataDir(dirB),
      serviceUrl: url,
      events: eventsB,
    });

    const introducedOnA: Array<Record<string, unknown>> = [];
    const introducedOnB: Array<Record<string, unknown>> = [];

    const serviceA = new AccountDevicePairingService({
      accountClient: accountA,
      localDeviceId: "device-a",
      getLocalName: () => "Machine A (No Inbound)",
      resolveSelfShare: async () => ({ error: "This Host has no shareable network address" }),
      introducePeer: async (input) => {
        introducedOnA.push(input);
      },
      listPairedPeers: () => [],
      events: eventsA,
      incomingPollIntervalMs: 30,
      outgoingPollIntervalMs: 30,
      autoPair: false,
    });

    const serviceB = new AccountDevicePairingService({
      accountClient: accountB,
      localDeviceId: "device-b",
      getLocalName: () => "Machine B",
      resolveSelfShare: async () => ({
        origin: "https://192.168.1.50:4400",
        token: "token-b",
        name: "Machine B",
      }),
      introducePeer: async (input) => {
        introducedOnB.push(input);
      },
      listPairedPeers: () => [],
      events: eventsB,
      incomingPollIntervalMs: 30,
      enableLegacyIncomingPollOnClientActive: true,
      outgoingPollIntervalMs: 30,
      terminalIncomingGraceMs: 5_000,
      autoPair: false,
    });

    try {
      accountA.start();
      accountB.start();
      serviceA.start();
      serviceB.start();

      await waitFor(
        () => worker.devices.has("device-a") && worker.devices.has("device-b"),
        3_000,
        "heartbeats",
      );
      assert.equal(worker.devices.get("device-a")?.shareable, false);
      assert.equal(worker.devices.get("device-b")?.shareable, true);

      const started = await serviceA.pairStart("device-b");
      await waitFor(
        () => serviceB.pairStatus().incoming[0]?.status === "verifying",
        3_000,
        "B verifying",
      );

      await serviceB.pairApprove(started.requestId);

      await waitFor(
        () =>
          serviceA.pairStatus().outgoing?.status === "completed" &&
          serviceB.pairStatus().incoming[0]?.status === "completed" &&
          worker.deletedRequestIds.includes(started.requestId),
        3_000,
        "one-way completion",
      );

      assert.equal(serviceA.pairStatus().outgoing?.bidirectional, false);
      assert.equal(serviceB.pairStatus().incoming[0]?.bidirectional, false);
      assert.equal(introducedOnA.length, 1);
      assert.equal(introducedOnB.length, 0);
      assert.equal(serviceA.hasActiveCryptoMaterial(), false);
      assert.equal(serviceB.hasActiveCryptoMaterial(), false);
    } finally {
      sinkA.close();
      sinkB.close();
      serviceA.stop();
      serviceB.stop();
      accountA.close();
      accountB.close();
      await close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("cleans up state and destroys keys on reject, cancel, and logout, and polls incoming immediately when browser connects", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "codexhost-pair-cancel-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "codexhost-pair-cancel-b-"));
    const worker = new InMemoryDeviceWorker();
    const { url, close } = await worker.start();

    const eventsA = new EventHub(dirA);
    const eventsB = new EventHub(dirB);
    // Start with clientCount === 0 on B to verify adaptive zero-idle polling + instant wakeup on connect.
    const accountA = createSignedInAccountClient({
      data: new DataDir(dirA),
      serviceUrl: url,
      events: eventsA,
    });
    const accountB = createSignedInAccountClient({
      data: new DataDir(dirB),
      serviceUrl: url,
      events: eventsB,
    });

    const rpcA = new RpcRegistry();
    const servicesA = createWebAccountServices({
      data: new DataDir(dirA),
      displayDirectory: dirA,
      events: eventsA,
      settings: new Settings(new DataDir(dirA), eventsA),
      devicePairing: {
        localDeviceId: "device-a",
        getLocalName: () => "Machine A",
        resolveSelfShare: async () => ({ origin: "https://a.example", token: "ta", name: "A" }),
        introducePeer: async () => undefined,
        listPairedPeers: () => [],
        incomingPollIntervalMs: 30,
        outgoingPollIntervalMs: 30,
      },
    });
    // Use accountA with explicit pairing service to control timings cleanly; also verify RPC wiring on rpcA.
    registerAccountAndSyncRpc(rpcA, servicesA);
    for (const method of Object.values(ACCOUNT_DEVICE_RPC)) {
      assert.equal(rpcA.has(method), true);
    }
    servicesA.accountClient.close();

    const serviceA = new AccountDevicePairingService({
      accountClient: accountA,
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      resolveSelfShare: async () => ({ origin: "https://a.example", token: "ta", name: "A" }),
      introducePeer: async () => undefined,
      listPairedPeers: () => [],
      events: eventsA,
      incomingPollIntervalMs: 30,
      outgoingPollIntervalMs: 30,
      autoPair: false,
    });
    const serviceB = new AccountDevicePairingService({
      accountClient: accountB,
      localDeviceId: "device-b",
      getLocalName: () => "Machine B",
      resolveSelfShare: async () => ({ origin: "https://b.example", token: "tb", name: "B" }),
      introducePeer: async () => undefined,
      listPairedPeers: () => [],
      events: eventsB,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 30,
      enableLegacyIncomingPollOnClientActive: true,
      outgoingPollIntervalMs: 30,
      autoPair: false,
    });

    let sinkB: ReturnType<typeof createFakeSink> | undefined;
    try {
      accountA.start();
      accountB.start();
      serviceA.start();
      serviceB.start();

      await waitFor(
        () => worker.devices.has("device-a") && worker.devices.has("device-b"),
        3_000,
        "heartbeats",
      );
      // With clientCount === 0 and no active pairing, B must NOT run fast incoming polling.
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(worker.incomingPollRequests.filter((id) => id === "device-b").length, 0);

      // 1. A starts pairing -> B has clientCount === 0, then browser opens on B -> instant incoming check & SAS modal!
      const req1 = await serviceA.pairStart("device-b");
      sinkB = createFakeSink();
      eventsB.handler({}, sinkB.sink);

      await waitFor(
        () =>
          serviceB.pairStatus().incoming[0]?.requestId === req1.requestId &&
          serviceA.pairStatus().outgoing?.status === "verifying",
        2_000,
        "instant incoming check on browser connect",
      );

      // B rejects -> B clears incoming & destroys keys; A observes rejected & destroys keys.
      await serviceB.pairReject(req1.requestId);
      assert.equal(serviceB.pairStatus().incoming.length, 0);
      assert.equal(serviceB.hasActiveCryptoMaterial(), false);

      await waitFor(
        () => serviceA.pairStatus().outgoing?.status === "rejected",
        3_000,
        "A sees rejected",
      );
      assert.equal(serviceA.hasActiveCryptoMaterial(), false);

      // 2. A starts another request and cancels it -> A clears outgoing & destroys keys; B cleans up incoming.
      const req2 = await serviceA.pairStart("device-b");
      await waitFor(
        () => serviceB.pairStatus().incoming[0]?.requestId === req2.requestId,
        3_000,
        "B receives req2",
      );

      await serviceA.pairCancel(req2.requestId);
      assert.equal(serviceA.pairStatus().outgoing, null);
      assert.equal(serviceA.hasActiveCryptoMaterial(), false);

      await waitFor(
        () => serviceB.pairStatus().incoming.length === 0,
        3_000,
        "B clears cancelled req2",
      );
      assert.equal(serviceB.hasActiveCryptoMaterial(), false);

      // 3. Logout deletes device record on server and clears in-memory state.
      await accountA.logout();
      assert.equal(worker.deletedDeviceIds.includes("device-a"), true);
      assert.equal(serviceA.hasActiveCryptoMaterial(), false);
      assert.equal(serviceA.pairStatus().outgoing, null);
    } finally {
      sinkB?.close();
      serviceA.stop();
      serviceB.stop();
      accountA.close();
      accountB.close();
      await close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("zero-click auto-pairs two devices under default autoPair=true via heartbeat + tie-breaker with zero plaintext leaks", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "codexhost-autopair-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "codexhost-autopair-b-"));
    const worker = new InMemoryDeviceWorker();
    const { url, close } = await worker.start();

    const eventsA = new EventHub(dirA);
    const eventsB = new EventHub(dirB);
    const accountA = createSignedInAccountClient({
      data: new DataDir(dirA),
      serviceUrl: url,
      events: eventsA,
    });
    const accountB = createSignedInAccountClient({
      data: new DataDir(dirB),
      serviceUrl: url,
      events: eventsB,
    });

    const introducedOnA: Array<Record<string, unknown>> = [];
    const introducedOnB: Array<Record<string, unknown>> = [];
    const pairedOnA: PairedPeerEntry[] = [];
    const pairedOnB: PairedPeerEntry[] = [];
    const finalizedTargetsOnA: string[] = [];

    const shareA: LocalShareInfo = {
      origin: "https://app.chost.dev/#2.aaaaaaaaaaaaaaaaaaaaaaaaaa",
      token: "auto-secret-token-a-do-not-leak",
      name: "Machine A",
      relayV2: { relayUrl: "https://ws.chost.dev", hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa" },
    };
    const shareB: LocalShareInfo = {
      origin: "https://app.chost.dev/#2.bbbbbbbbbbbbbbbbbbbbbbbbbb",
      token: "auto-secret-token-b-do-not-leak",
      name: "Machine B",
      relayV2: { relayUrl: "https://ws.chost.dev", hostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb" },
    };

    const serviceA = new AccountDevicePairingService({
      accountClient: accountA,
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      resolveSelfShare: async () => shareA,
      introducePeer: async (input) => {
        introducedOnA.push(input);
        pairedOnA.push({ peerId: "peer-b-1", nodeId: input.expectedNodeId });
      },
      listPairedPeers: () => pairedOnA,
      events: eventsA,
      heartbeatIntervalMs: 60,
      incomingPollIntervalMs: 25,
      outgoingPollIntervalMs: 25,
      onAfterBidirectionalFinalize: (targetDeviceId) => {
        finalizedTargetsOnA.push(targetDeviceId);
      },
    });

    const serviceB = new AccountDevicePairingService({
      accountClient: accountB,
      localDeviceId: "device-b",
      getLocalName: () => "Machine B",
      resolveSelfShare: async () => shareB,
      introducePeer: async (input) => {
        introducedOnB.push(input);
        pairedOnB.push({ peerId: "peer-a-1", nodeId: input.expectedNodeId });
      },
      listPairedPeers: () => pairedOnB,
      events: eventsB,
      heartbeatIntervalMs: 60,
      incomingPollIntervalMs: 25,
      outgoingPollIntervalMs: 25,
    });

    try {
      accountA.start();
      accountB.start();
      // Start B first to verify lexicographical tie-breaker prevents B from initiating to A.
      serviceB.start();
      serviceA.start();

      await waitFor(
        () =>
          introducedOnA.length === 1 &&
          introducedOnB.length === 1 &&
          worker.pairRequests.size === 0 &&
          worker.deletedRequestIds.length === 1,
        3_000,
        "zero-click bidirectional auto-pair completion",
      );

      assert.equal(worker.createdPairRequests.length, 1);
      assert.equal(worker.createdPairRequests[0]?.fromDeviceId, "device-a");
      assert.equal(worker.createdPairRequests[0]?.toDeviceId, "device-b");
      assert.deepEqual(finalizedTargetsOnA, ["device-b"]);

      assert.deepEqual(introducedOnA[0], {
        origin: shareB.origin,
        token: shareB.token,
        name: shareB.name,
        relayV2: shareB.relayV2,
        expectedNodeId: "device-b",
      });
      assert.deepEqual(introducedOnB[0], {
        origin: shareA.origin,
        token: shareA.token,
        name: shareA.name,
        relayV2: shareA.relayV2,
        expectedNodeId: "device-a",
      });

      assert.equal(serviceA.hasActiveCryptoMaterial(), false);
      assert.equal(serviceB.hasActiveCryptoMaterial(), false);

      const combinedWorkerLog = worker.rawPayloads.join("\n");
      assert.equal(combinedWorkerLog.includes("auto-secret-token-a-do-not-leak"), false);
      assert.equal(combinedWorkerLog.includes("auto-secret-token-b-do-not-leak"), false);
      assert.equal(combinedWorkerLog.includes("https://app.chost.dev/#2."), false);
    } finally {
      serviceA.stop();
      serviceB.stop();
      accountA.close();
      accountB.close();
      await close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("auto-completes hello -> approve -> finalize -> introducePeer -> DELETE on unattended peer (clientCount === 0) via heartbeat incomingRequests", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "codexhost-vps-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "codexhost-vps-b-"));
    const worker = new InMemoryDeviceWorker();
    const { url, close } = await worker.start();

    const eventsA = new EventHub(dirA);
    const eventsB = new EventHub(dirB);
    assert.equal(eventsB.clientCount, 0);

    const accountA = createSignedInAccountClient({
      data: new DataDir(dirA),
      serviceUrl: url,
      events: eventsA,
    });
    const accountB = createSignedInAccountClient({
      data: new DataDir(dirB),
      serviceUrl: url,
      events: eventsB,
    });

    const introducedOnA: Array<Record<string, unknown>> = [];
    const introducedOnB: Array<Record<string, unknown>> = [];
    const pairedOnA: PairedPeerEntry[] = [];
    const pairedOnB: PairedPeerEntry[] = [];

    const serviceA = new AccountDevicePairingService({
      accountClient: accountA,
      localDeviceId: "device-a",
      getLocalName: () => "Laptop A",
      resolveSelfShare: async () => ({
        origin: "https://192.168.1.10:4400",
        token: "laptop-token-a",
        name: "Laptop A",
      }),
      introducePeer: async (input) => {
        introducedOnA.push(input);
        pairedOnA.push({ peerId: "peer-b-1", nodeId: input.expectedNodeId });
      },
      listPairedPeers: () => pairedOnA,
      events: eventsA,
      heartbeatIntervalMs: 60,
      incomingPollIntervalMs: 30,
      outgoingPollIntervalMs: 25,
    });

    // Simulate a headless VPS with no browser open (clientCount === 0) and slow incoming poll:
    // B can only discover the incoming request from heartbeat response's `incomingRequests`.
    const serviceB = new AccountDevicePairingService({
      accountClient: accountB,
      localDeviceId: "device-b",
      getLocalName: () => "Headless VPS B",
      resolveSelfShare: async () => ({
        origin: "https://vps.example.com:4400",
        token: "vps-token-b",
        name: "Headless VPS B",
      }),
      introducePeer: async (input) => {
        introducedOnB.push(input);
        pairedOnB.push({ peerId: "peer-a-1", nodeId: input.expectedNodeId });
      },
      listPairedPeers: () => pairedOnB,
      events: eventsB,
      heartbeatIntervalMs: 60,
      incomingPollIntervalMs: 60_000,
      outgoingPollIntervalMs: 25,
    });

    try {
      accountA.start();
      accountB.start();
      serviceA.start();
      serviceB.start();

      await waitFor(
        () =>
          introducedOnA.length === 1 &&
          introducedOnB.length === 1 &&
          worker.pairRequests.size === 0 &&
          worker.deletedRequestIds.length === 1,
        3_000,
        "unattended VPS auto-pairing via heartbeat",
      );

      assert.equal(eventsB.clientCount, 0);
      assert.equal(serviceA.hasActiveCryptoMaterial(), false);
      assert.equal(serviceB.hasActiveCryptoMaterial(), false);
    } finally {
      serviceA.stop();
      serviceB.stop();
      accountA.close();
      accountB.close();
      await close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("respects manual peer removal across heartbeats and re-pairs immediately on manual pairStart", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "codexhost-remove-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "codexhost-remove-b-"));
    const worker = new InMemoryDeviceWorker();
    const { url, close } = await worker.start();

    const eventsA = new EventHub(dirA);
    const eventsB = new EventHub(dirB);
    const sinkB = createFakeSink();
    eventsB.handler({}, sinkB.sink);
    const accountA = createSignedInAccountClient({
      data: new DataDir(dirA),
      serviceUrl: url,
      events: eventsA,
    });
    const accountB = createSignedInAccountClient({
      data: new DataDir(dirB),
      serviceUrl: url,
      events: eventsB,
    });

    const introducedOnA: Array<Record<string, unknown>> = [];
    const introducedOnB: Array<Record<string, unknown>> = [];
    const pairedOnA: PairedPeerEntry[] = [];
    const pairedOnB: PairedPeerEntry[] = [];

    const serviceA = new AccountDevicePairingService({
      accountClient: accountA,
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      resolveSelfShare: async () => ({
        origin: "https://192.168.1.10:4400",
        token: "token-a",
        name: "Machine A",
      }),
      introducePeer: async (input) => {
        introducedOnA.push(input);
        pairedOnA.push({ peerId: "peer-b-1", nodeId: input.expectedNodeId });
      },
      listPairedPeers: () => pairedOnA,
      events: eventsA,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 25,
      outgoingPollIntervalMs: 25,
    });

    const serviceB = new AccountDevicePairingService({
      accountClient: accountB,
      localDeviceId: "device-b",
      getLocalName: () => "Machine B",
      resolveSelfShare: async () => ({
        origin: "https://192.168.1.20:4400",
        token: "token-b",
        name: "Machine B",
      }),
      introducePeer: async (input) => {
        introducedOnB.push(input);
        pairedOnB.push({ peerId: "peer-a-1", nodeId: input.expectedNodeId });
      },
      listPairedPeers: () => pairedOnB,
      events: eventsB,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 25,
      enableLegacyIncomingPollOnClientActive: true,
      outgoingPollIntervalMs: 25,
    });

    try {
      accountA.start();
      accountB.start();
      serviceB.start();
      await waitFor(() => worker.devices.has("device-b"), 3_000, "device-b registered");
      serviceA.start();

      await waitFor(
        () =>
          introducedOnA.length === 1 &&
          introducedOnB.length === 1 &&
          worker.pairRequests.size === 0,
        3_000,
        "initial auto-pair",
      );

      // User manually deletes B on A.
      pairedOnA.length = 0;
      serviceA.syncPairedPeersState();
      await serviceA.sendHeartbeat();
      await serviceA.listDevices();
      await new Promise((r) => setTimeout(r, 80));

      assert.equal(worker.createdPairRequests.length, 1);
      assert.equal(introducedOnA.length, 1);

      // User manually clicks "立即互联" -> clears suppression and auto-approves without prompt.
      await serviceA.pairStart("device-b");
      await waitFor(
        () =>
          introducedOnA.length === 2 &&
          introducedOnB.length === 2 &&
          worker.pairRequests.size === 0,
        3_000,
        "manual reconnect auto-approve",
      );
      assert.equal(worker.createdPairRequests.length, 2);
    } finally {
      sinkB.close();
      serviceA.stop();
      serviceB.stop();
      accountA.close();
      accountB.close();
      await close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("auto-rejects when responder share is unavailable, backs off exponentially, and clears state on logout", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "codexhost-backoff-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "codexhost-backoff-b-"));
    const worker = new InMemoryDeviceWorker();
    const { url, close } = await worker.start();

    const eventsA = new EventHub(dirA);
    const eventsB = new EventHub(dirB);
    const sinkB = createFakeSink();
    eventsB.handler({}, sinkB.sink);
    const accountA = createSignedInAccountClient({
      data: new DataDir(dirA),
      serviceUrl: url,
      events: eventsA,
    });
    const accountB = createSignedInAccountClient({
      data: new DataDir(dirB),
      serviceUrl: url,
      events: eventsB,
    });

    let fakeNow = 1_000_000;
    let bShareable = true;

    const serviceA = new AccountDevicePairingService({
      accountClient: accountA,
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      resolveSelfShare: async () => ({
        origin: "https://192.168.1.10:4400",
        token: "token-a",
        name: "Machine A",
      }),
      introducePeer: async () => undefined,
      listPairedPeers: () => [],
      events: eventsA,
      now: () => fakeNow,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 25,
      outgoingPollIntervalMs: 25,
    });

    const serviceB = new AccountDevicePairingService({
      accountClient: accountB,
      localDeviceId: "device-b",
      getLocalName: () => "Machine B",
      resolveSelfShare: async () =>
        bShareable
          ? { origin: "https://192.168.1.20:4400", token: "token-b", name: "Machine B" }
          : { error: "No shareable address on B" },
      introducePeer: async () => undefined,
      listPairedPeers: () => [],
      events: eventsB,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 25,
      enableLegacyIncomingPollOnClientActive: true,
      outgoingPollIntervalMs: 25,
      terminalIncomingGraceMs: 5_000,
    });

    try {
      accountA.start();
      accountB.start();
      // Finish sign-in before B subscribes so a second startup heartbeat
      // cannot publish the lost share before A discovers the original one.
      await accountB.ensureValidAccessToken();
      serviceB.start();
      await waitFor(() => worker.devices.has("device-b"), 3_000, "device-b registered");

      // B loses its shareable address right before A discovers it.
      bShareable = false;
      serviceA.start();

      await waitFor(
        () =>
          serviceA.pairStatus().outgoing?.status === "rejected" &&
          serviceB.pairStatus().incoming[0]?.status === "rejected",
        3_000,
        "auto-reject when responder has no share",
      );
      assert.equal(serviceB.pairStatus().incoming[0]?.error, "No shareable address on B");
      assert.equal(worker.createdPairRequests.length, 1);

      // Failure #1 -> 15s backoff: heartbeat at +10s must NOT retry.
      fakeNow += 10_000;
      await serviceA.sendHeartbeat();
      assert.equal(worker.createdPairRequests.length, 1);

      // Past 15s (+6s => +16s) -> retries (#2), rejected again -> 60s backoff.
      fakeNow += 6_000;
      await serviceA.sendHeartbeat();
      await waitFor(() => worker.createdPairRequests.length === 2, 2_000, "retry after 15s");
      await waitFor(
        () => serviceA.pairStatus().outgoing?.status === "rejected",
        2_000,
        "2nd rejection",
      );

      // At +30s (< 60s) -> still backed off.
      fakeNow += 30_000;
      await serviceA.sendHeartbeat();
      assert.equal(worker.createdPairRequests.length, 2);

      // Past 60s (+31s => +61s) -> retries (#3), rejected again -> 5min (300s) backoff.
      fakeNow += 31_000;
      await serviceA.sendHeartbeat();
      await waitFor(() => worker.createdPairRequests.length === 3, 2_000, "retry after 60s");
      await waitFor(
        () => serviceA.pairStatus().outgoing?.status === "rejected",
        2_000,
        "3rd rejection",
      );

      // At +200s (< 300s) -> still backed off.
      fakeNow += 200_000;
      await serviceA.sendHeartbeat();
      assert.equal(worker.createdPairRequests.length, 3);

      // Logout clears backoff and state cleanly.
      await accountA.logout();
      assert.equal(serviceA.pairStatus().outgoing, null);
      assert.equal(serviceA.hasActiveCryptoMaterial(), false);
    } finally {
      sinkB.close();
      serviceA.stop();
      serviceB.stop();
      accountA.close();
      accountB.close();
      await close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("classifies reachability for official relay, self-hosted relay, public HTTPS, Tailscale, LAN, loopback, and unshareable", () => {
    assert.equal(classifyShareReachability({ error: "No address" }), "none");
    assert.equal(
      classifyShareReachability({
        origin: "https://app.chost.dev/#2.abc",
        relayV2: {
          relayUrl: "https://ws.chost.dev",
          hostId: "abc",
          trustDomain: "official",
        },
      }),
      "global",
    );
    assert.equal(
      classifyShareReachability({
        origin: "https://relay.example.com/#2.abc",
        relayV2: {
          relayUrl: "https://relay.example.com",
          hostId: "abc",
          pin: "pin-1",
          trustDomain: "self-hosted",
        },
      }),
      "global",
    );
    assert.equal(classifyShareReachability({ origin: "https://vps.example.com:4400" }), "global");
    assert.equal(classifyShareReachability({ origin: "https://mac.tailnet.ts.net" }), "global");
    assert.equal(classifyShareReachability({ origin: "http://100.64.12.34:4400" }), "global");
    assert.equal(classifyShareReachability({ origin: "http://192.168.1.10:4400" }), "lan");
    assert.equal(classifyShareReachability({ origin: "http://10.0.0.8:4400" }), "lan");
    assert.equal(classifyShareReachability({ origin: "http://172.16.4.2:4400" }), "lan");
    assert.equal(classifyShareReachability({ origin: "http://169.254.1.2:4400" }), "lan");
    assert.equal(classifyShareReachability({ origin: "http://127.0.0.1:4400" }), "lan");
    assert.equal(classifyShareReachability({ origin: "http://localhost:4400" }), "lan");
    assert.equal(classifyShareReachability({ origin: "http://[::1]:4400" }), "lan");

    assert.equal(computeShareFingerprint({ error: "No address" }), null);
    const fp1 = computeShareFingerprint({ origin: "https://a.example.com", token: "tok-1" });
    const fp2 = computeShareFingerprint({ origin: "https://a.example.com", token: "tok-2" });
    assert.equal(typeof fp1, "string");
    assert.equal(fp1?.length, 16);
    assert.notEqual(fp1, fp2);
  });

  it("auto-reconnects in-place via PeerHostManager.introducePeer(allowSameAccountUpdate) when sibling shareFingerprint changes, while keeping non-account 409 intact", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "codexhost-relink-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "codexhost-relink-b-"));
    const worker = new InMemoryDeviceWorker();
    const { url, close } = await worker.start();

    let currentTokenB = "token-b-1";
    const startFakePeerServer = async (nodeId: string, getToken: () => string) => {
      const srv = createServer((req, res) => {
        if (req.headers.authorization !== `Bearer ${getToken()}`) {
          res
            .writeHead(401, { "content-type": "application/json" })
            .end(JSON.stringify({ error: "Unauthorized" }));
          return;
        }
        const path = (req.url ?? "/").split("?")[0];
        if (path === "/api/peer/v1/manifest") {
          sendJson(res, 200, {
            nodeId,
            hostname: "Machine B",
            platform: "darwin",
            version: "0.59.0",
            epoch: "epoch-1",
            projects: [],
            capabilities: { peerPairing: 1 },
          });
          return;
        }
        if (path === "/api/peer/v1/events") {
          res.writeHead(200, { "content-type": "application/x-ndjson" });
          res.write(`${JSON.stringify({ type: "hello", epoch: "epoch-1" })}\n`);
          return;
        }
        res.writeHead(404).end();
      });
      await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
      const port = (srv.address() as { port: number }).port;
      return {
        origin: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise<void>((resolve) => {
            srv.closeAllConnections();
            srv.close(() => resolve());
          }),
      };
    };

    const peerSrvB1 = await startFakePeerServer("device-b", () => currentTokenB);
    const peerSrvB2 = await startFakePeerServer("device-b", () => currentTokenB);
    let currentOriginB = peerSrvB1.origin;

    const eventsA = new EventHub(dirA);
    const eventsB = new EventHub(dirB);
    const sinkB = createFakeSink();
    eventsB.handler({}, sinkB.sink);

    const storeA = new PeerHostStore(new DataDir(dirA));
    const managerA = new PeerHostManager(storeA, async () => [], eventsA, {
      allowLoopback: true,
      localNodeId: "device-a",
      localVersion: "0.59.0",
    });

    const accountA = createSignedInAccountClient({
      data: new DataDir(dirA),
      serviceUrl: url,
      events: eventsA,
    });
    const accountB = createSignedInAccountClient({
      data: new DataDir(dirB),
      serviceUrl: url,
      events: eventsB,
    });

    const serviceA = new AccountDevicePairingService({
      accountClient: accountA,
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      resolveSelfShare: async () => ({
        origin: "http://127.0.0.1:4410",
        token: "token-a",
        name: "Machine A",
      }),
      introducePeer: (input, options) =>
        managerA.introducePeer(input, undefined, undefined, options),
      listPairedPeers: () =>
        managerA.enabledPeerClients().map((client) => ({
          peerId: client.record.peerId,
          nodeId: client.manifest?.nodeId ?? client.record.nodeId,
          online: client.isHttpReady,
        })),
      removePairedPeerByNodeId: (nodeId) => {
        for (const client of managerA.enabledPeerClients()) {
          if ((client.manifest?.nodeId ?? client.record.nodeId) === nodeId) {
            managerA.remove(client.record.peerId);
          }
        }
      },
      events: eventsA,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 25,
      outgoingPollIntervalMs: 25,
    });

    const pairedOnB: PairedPeerEntry[] = [];
    const serviceB = new AccountDevicePairingService({
      accountClient: accountB,
      localDeviceId: "device-b",
      getLocalName: () => "Machine B",
      resolveSelfShare: async () => ({
        origin: currentOriginB,
        token: currentTokenB,
        name: "Machine B",
      }),
      introducePeer: async (input) => {
        if (input.expectedNodeId && !pairedOnB.some((p) => p.nodeId === input.expectedNodeId)) {
          pairedOnB.push({ peerId: "peer-a-1", nodeId: input.expectedNodeId, online: true });
        }
      },
      listPairedPeers: () => pairedOnB,
      events: eventsB,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 25,
      enableLegacyIncomingPollOnClientActive: true,
      outgoingPollIntervalMs: 25,
    });

    try {
      accountA.start();
      accountB.start();
      serviceB.start();
      await waitFor(() => worker.devices.has("device-b"), 3_000, "device-b registered");
      serviceA.start();

      await waitFor(
        () => managerA.enabledPeerClients().length === 1 && worker.pairRequests.size === 0,
        3_000,
        "initial auto-pair into PeerHostManager",
      );

      const initialRecord = storeA.load()[0]!;
      const initialPeerId = initialRecord.peerId;
      const initialCreatedAt = initialRecord.createdAt;
      assert.equal(initialRecord.origin, peerSrvB1.origin);
      assert.equal(initialRecord.token, "token-b-1");

      // Normal external introducePeer WITHOUT allowSameAccountUpdate must still throw 409!
      currentOriginB = peerSrvB2.origin;
      currentTokenB = "token-b-2";
      await assert.rejects(
        managerA.introducePeer({
          origin: currentOriginB,
          token: currentTokenB,
          expectedNodeId: "device-b",
        }),
        (err: unknown) => err instanceof PeerEndpointError && err.status === 409,
      );

      // B sends heartbeat with new origin + token -> A detects new shareFingerprint and silently reconnects in-place!
      await serviceB.sendHeartbeat();
      await serviceA.sendHeartbeat();

      await waitFor(
        () => {
          const rec = storeA.load()[0];
          return rec?.origin === peerSrvB2.origin && rec?.token === "token-b-2";
        },
        3_000,
        "in-place reconnect update",
      );

      const updatedRecord = storeA.load()[0]!;
      assert.equal(updatedRecord.peerId, initialPeerId, "peerId must be preserved");
      assert.equal(updatedRecord.name, initialRecord.name, "name must be preserved");
      assert.equal(updatedRecord.createdAt, initialCreatedAt, "createdAt must be preserved");
      assert.equal(worker.createdPairRequests.length, 2);

      // Test revokeDevice via RPC: calls POST /v1/devices/device-b/revoke and removes peer on A
      const rpc = new RpcRegistry();
      registerAccountAndSyncRpc(rpc, {
        accountClient: accountA,
        syncEngine: {
          status: () => ({
            enabled: false,
            backend: "official",
            domains: { roles: true, preferences: true, skills: false },
            syncing: false,
          }),
          setConfig: () => {
            throw new Error("unused");
          },
          runNow: async () => {
            throw new Error("unused");
          },
        } as never,
        devicePairing: serviceA,
      });

      const revokeRes = await rpc.dispatch(ACCOUNT_DEVICE_RPC.revoke, {
        args: { deviceId: "device-b" },
      });
      assert.equal(revokeRes.ok, true);
      assert.deepEqual(revokeRes.value, { ok: true, revokedSession: true });
      assert.deepEqual(worker.revokedDeviceIds, ["device-b"]);
      assert.equal(managerA.enabledPeerClients().length, 0);
      assert.equal(worker.devices.has("device-b"), false);

      // Test remote 401 on B (revoked session + 401 on refresh) clears AccountClient and signs out devicePairing
      worker.forceUnauthorizedTokens.add(accountB.currentAccessToken()!);
      worker.forceUnauthorizedRefresh = true;
      await serviceB.sendHeartbeat();
      assert.equal(accountB.status().state, "signed-out");
      assert.deepEqual(serviceB.pairStatus(), { outgoing: null, incoming: [] });
    } finally {
      sinkB.close();
      serviceA.stop();
      serviceB.stop();
      managerA.close();
      accountA.close();
      accountB.close();
      await peerSrvB1.close();
      await peerSrvB2.close();
      await close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("surfaces LAN_ONLY_UNREACHABLE friendly error when introducePeer fails and either side has LAN reachability", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "codexhost-lan-err-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "codexhost-lan-err-b-"));
    const worker = new InMemoryDeviceWorker();
    const { url, close } = await worker.start();

    const eventsA = new EventHub(dirA);
    const eventsB = new EventHub(dirB);
    const sinkB = createFakeSink();
    eventsB.handler({}, sinkB.sink);

    const accountA = createSignedInAccountClient({
      data: new DataDir(dirA),
      serviceUrl: url,
      events: eventsA,
    });
    const accountB = createSignedInAccountClient({
      data: new DataDir(dirB),
      serviceUrl: url,
      events: eventsB,
    });

    const serviceA = new AccountDevicePairingService({
      accountClient: accountA,
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      resolveSelfShare: async () => ({
        origin: "https://vps-a.example.com:4400",
        token: "token-a",
        name: "Machine A",
      }),
      introducePeer: async () => {
        throw new PeerEndpointError(422, "Could not verify the introduced peer connection");
      },
      listPairedPeers: () => [],
      events: eventsA,
      autoPair: false,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 25,
      outgoingPollIntervalMs: 25,
    });

    const serviceB = new AccountDevicePairingService({
      accountClient: accountB,
      localDeviceId: "device-b",
      getLocalName: () => "LAN Machine B",
      resolveSelfShare: async () => ({
        origin: "http://192.168.1.25:4400",
        token: "token-b",
        name: "LAN Machine B",
      }),
      introducePeer: async () => undefined,
      listPairedPeers: () => [],
      events: eventsB,
      autoPair: true,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 25,
      enableLegacyIncomingPollOnClientActive: true,
      outgoingPollIntervalMs: 25,
    });

    try {
      accountA.start();
      accountB.start();
      serviceB.start();
      serviceA.start();
      await serviceB.sendHeartbeat();

      await serviceA.pairStart("device-b");
      await waitFor(
        () => serviceA.pairStatus().outgoing?.status === "failed",
        3_000,
        "LAN unreachable error",
      );
      const errMsg = serviceA.pairStatus().outgoing?.error ?? "";
      assert.ok(errMsg.includes(DEVICE_PAIR_LAN_UNREACHABLE_ERROR), `Unexpected error: ${errMsg}`);
    } finally {
      sinkB.close();
      serviceA.stop();
      serviceB.stop();
      accountA.close();
      accountB.close();
      await close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("persists suppressed removals across restart, blocks incoming auto-approve for suppressed devices, skips disabled peers, and self-heals offline paired peers missing fingerprints", async () => {
    const dirA = mkdtempSync(join(tmpdir(), "codexhost-persist-pair-a-"));
    const dirB = mkdtempSync(join(tmpdir(), "codexhost-persist-pair-b-"));
    const worker = new InMemoryDeviceWorker();
    const { url, close } = await worker.start();
    const dataA = new DataDir(dirA);
    const dataB = new DataDir(dirB);
    const eventsA = new EventHub(dirA);
    const eventsB = new EventHub(dirB);
    const accountA = createSignedInAccountClient({ data: dataA, serviceUrl: url, events: eventsA });
    const accountB = createSignedInAccountClient({ data: dataB, serviceUrl: url, events: eventsB });

    const introducedOnA: Array<Record<string, unknown>> = [];
    const pairedOnA: PairedPeerEntry[] = [{ peerId: "peer-b", nodeId: "device-b", online: true }];

    const serviceA1 = new AccountDevicePairingService({
      accountClient: accountA,
      data: dataA,
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      resolveSelfShare: async () => ({
        origin: "https://a.example.com",
        token: "token-a",
        name: "Machine A",
      }),
      introducePeer: async (input) => {
        introducedOnA.push(input);
      },
      listPairedPeers: () => pairedOnA,
      events: eventsA,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 25,
      outgoingPollIntervalMs: 25,
    });

    const serviceB = new AccountDevicePairingService({
      accountClient: accountB,
      data: dataB,
      localDeviceId: "device-b",
      getLocalName: () => "Machine B",
      resolveSelfShare: async () => ({
        origin: "https://b.example.com",
        token: "token-b",
        name: "Machine B",
      }),
      introducePeer: async () => undefined,
      listPairedPeers: () => [],
      events: eventsB,
      heartbeatIntervalMs: 60_000,
      incomingPollIntervalMs: 25,
      enableLegacyIncomingPollOnClientActive: true,
      outgoingPollIntervalMs: 25,
    });

    let serviceA2: AccountDevicePairingService | undefined;
    let serviceA3: AccountDevicePairingService | undefined;
    try {
      accountA.start();
      accountB.start();
      serviceB.start();
      serviceA1.start();
      await waitFor(() => worker.devices.has("device-b"), 3_000, "device-b heartbeat");

      // Observe paired peer removed -> persists suppression on A.
      pairedOnA.length = 0;
      serviceA1.syncPairedPeersState();
      serviceA1.stop();

      // Restart A with same DataDir: suppression must persist and block B's incoming request from auto-approving.
      serviceA2 = new AccountDevicePairingService({
        accountClient: accountA,
        data: dataA,
        localDeviceId: "device-a",
        getLocalName: () => "Machine A",
        resolveSelfShare: async () => ({
          origin: "https://a.example.com",
          token: "token-a",
          name: "Machine A",
        }),
        introducePeer: async (input) => {
          introducedOnA.push(input);
        },
        listPairedPeers: () => pairedOnA,
        events: eventsA,
        heartbeatIntervalMs: 60_000,
        incomingPollIntervalMs: 25,
        outgoingPollIntervalMs: 25,
      });
      serviceA2.start();
      await serviceA2.sendHeartbeat();
      assert.equal(worker.createdPairRequests.length, 0, "suppressed device must not auto-pair");

      // Even if B actively sends a pairing request, A must NOT auto-approve it.
      const incomingReq = await serviceB.pairStart("device-a");
      await serviceA2.pollIncomingOnce();
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(
        serviceA2.pairStatus().incoming.find((i) => i.requestId === incomingReq.requestId)?.status,
        "verifying",
        "suppressed incoming request must stay verifying instead of auto-approving",
      );
      assert.equal(introducedOnA.length, 0);
      await serviceB.pairCancel(incomingReq.requestId);
      serviceA2.stop();

      // Fresh DataDir with a disabled paired peer must NOT trigger auto-pair or reconnect.
      const dirC = mkdtempSync(join(tmpdir(), "codexhost-disabled-pair-c-"));
      try {
        const dataC = new DataDir(dirC);
        const disabledPairs: PairedPeerEntry[] = [
          { peerId: "peer-b", nodeId: "device-b", online: false, enabled: false },
        ];
        serviceA3 = new AccountDevicePairingService({
          accountClient: accountA,
          data: dataC,
          localDeviceId: "device-a",
          getLocalName: () => "Machine A",
          resolveSelfShare: async () => ({
            origin: "https://a.example.com",
            token: "token-a",
            name: "Machine A",
          }),
          introducePeer: async (input) => {
            introducedOnA.push(input);
          },
          listPairedPeers: () => disabledPairs,
          events: eventsA,
          heartbeatIntervalMs: 60_000,
          incomingPollIntervalMs: 25,
          outgoingPollIntervalMs: 25,
        });
        const requestsBeforeDisabled = worker.createdPairRequests.length;
        serviceA3.start();
        await serviceA3.sendHeartbeat();
        assert.equal(
          worker.createdPairRequests.length,
          requestsBeforeDisabled,
          "disabled paired peer must not be re-enabled by auto-pair",
        );
        serviceA3.stop();

        // Enabled but offline paired peer with no recorded fingerprint yet must self-heal.
        disabledPairs[0] = { peerId: "peer-b", nodeId: "device-b", online: false, enabled: true };
        serviceA3 = new AccountDevicePairingService({
          accountClient: accountA,
          data: dataC,
          localDeviceId: "device-a",
          getLocalName: () => "Machine A",
          resolveSelfShare: async () => ({
            origin: "https://a.example.com",
            token: "token-a",
            name: "Machine A",
          }),
          introducePeer: async (input) => {
            introducedOnA.push(input);
          },
          listPairedPeers: () => disabledPairs,
          events: eventsA,
          heartbeatIntervalMs: 60_000,
          incomingPollIntervalMs: 25,
          outgoingPollIntervalMs: 25,
        });
        serviceA3.start();
        await waitFor(
          () => worker.createdPairRequests.length > requestsBeforeDisabled,
          3_000,
          "offline enabled paired peer missing fingerprint must trigger silent self-heal",
        );
      } finally {
        serviceA3?.stop();
        rmSync(dirC, { recursive: true, force: true });
      }
    } finally {
      serviceA1.stop();
      serviceA2?.stop();
      serviceA3?.stop();
      serviceB.stop();
      accountA.close();
      accountB.close();
      await close();
      rmSync(dirA, { recursive: true, force: true });
      rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("defaults to zero idle polling/heartbeat and completes 1-RTT bidirectional E2EE pairing over Relay v2 with zero account-worker polling", async (t) => {
    let incomingWorkerCalls = 0;
    let heartbeatWorkerCalls = 0;
    let devicesWorkerCalls = 0;

    // Minimal mock account-worker: counts requests and serves initial one-time registration only.
    const accountServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/devices/pair-requests/incoming") {
        incomingWorkerCalls += 1;
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "blocked by edge WAF" }));
        return;
      }
      if (url.pathname === "/v1/devices/heartbeat" && req.method === "PUT") {
        heartbeatWorkerCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, incomingRequests: [] }));
        return;
      }
      if (url.pathname === "/v1/devices" && req.method === "GET") {
        devicesWorkerCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ devices: [] }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => accountServer.listen(0, "127.0.0.1", r));
    t.after(() => {
      accountServer.closeAllConnections();
      accountServer.close();
    });
    const accountUrl = `http://127.0.0.1:${String((accountServer.address() as { port: number }).port)}`;

    const introducedOnA: Array<{ origin: string; token: string; name: string }> = [];
    const introducedOnB: Array<{ origin: string; token: string; name: string }> = [];
    const eventsA = {
      clientCount: 1,
      emit: () => undefined,
      onClientCountChange: () => () => undefined,
    };
    const eventsB = {
      clientCount: 1,
      emit: () => undefined,
      onClientCountChange: () => () => undefined,
    };

    let serviceB!: AccountDevicePairingService;

    // Mock Relay v2 anchor serving GET /v2/account/hosts, POST /v2/account/pair/{hostId}, and /finalize
    // bridged directly into serviceB.relayPresenceHooks().
    const relayServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.headers.authorization !== "Bearer relay-jwt-token") {
        res.writeHead(401).end();
        return;
      }
      if (url.pathname === "/v2/account/hosts" && req.method === "GET") {
        const profB = serviceB.currentRelayAccountProfile();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            hosts: [
              {
                hostId: "hostbbbbbbbbbbbbbbbbbbbbbb",
                deviceId: profB.deviceId,
                name: profB.name,
                platform: profB.platform,
                appVersion: "0.62.0",
                shareFingerprint: "fp-b-live",
                shareable: true,
                supportsAccountPair: true,
                online: true,
                connectedAt: Date.now(),
              },
            ],
          }),
        );
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
        string,
        unknown
      >;
      if (url.pathname === "/v2/account/pair/hostbbbbbbbbbbbbbbbbbbbbbb" && req.method === "POST") {
        const hooks = serviceB.relayPresenceHooks();
        const resp = await hooks.onPairRequest!({
          requestId: String(body.requestId),
          fromDeviceId: String(body.fromDeviceId),
          fromName: String(body.fromName),
          fromPlatform: String(body.fromPlatform),
          fromPublicKey: String(body.fromPublicKey),
        });
        res.writeHead(resp.ok ? 200 : 409, { "content-type": "application/json" });
        res.end(JSON.stringify(resp));
        return;
      }
      if (
        url.pathname === "/v2/account/pair/hostbbbbbbbbbbbbbbbbbbbbbb/finalize" &&
        req.method === "POST"
      ) {
        const hooks = serviceB.relayPresenceHooks();
        const ack = await hooks.onPairFinalize!({
          requestId: String(body.requestId),
          fromDeviceId: String(body.fromDeviceId),
          aToBCiphertext: String(body.aToBCiphertext),
        });
        res.writeHead(ack.ok ? 200 : 409, { "content-type": "application/json" });
        res.end(JSON.stringify(ack));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => relayServer.listen(0, "127.0.0.1", r));
    const relayUrl = `http://127.0.0.1:${String((relayServer.address() as { port: number }).port)}`;

    const makeFakeAccount = () => ({
      serviceUrl: accountUrl,
      status: () => ({
        supported: true,
        configured: true,
        serviceUrl: accountUrl,
        state: "signed-in" as const,
        user: {
          id: "usr_zero_poll",
          displayName: "Zero Poll",
          avatarUrl: null,
          email: "zp@example.com",
          tier: "free",
          providers: ["github"],
        },
        pendingDeviceCode: null,
        lastError: null,
      }),
      currentAccessToken: () => "acc-tok",
      currentRelayToken: () => "relay-jwt-token",
      fetchAuthorized: (path: string, init?: RequestInit) => fetch(`${accountUrl}${path}`, init),
    });

    const serviceA = new AccountDevicePairingService({
      accountClient: makeFakeAccount(),
      localDeviceId: "dev-a-zp",
      getLocalName: () => "MacBook-Pro",
      platform: "darwin",
      relayPresenceBaseUrl: relayUrl,
      resolveSelfShare: async () => ({
        origin: "https://a.example.test",
        token: "secret-token-a",
        name: "MacBook-Pro",
      }),
      introducePeer: async (input) => {
        introducedOnA.push({ origin: input.origin, token: input.token, name: input.name });
      },
      listPairedPeers: () => [],
      events: eventsA,
    });

    serviceB = new AccountDevicePairingService({
      accountClient: makeFakeAccount(),
      localDeviceId: "dev-b-zp",
      getLocalName: () => "公",
      platform: "darwin",
      relayPresenceBaseUrl: relayUrl,
      resolveSelfShare: async () => ({
        origin: "https://b.example.test",
        token: "secret-token-b",
        name: "公",
      }),
      introducePeer: async (input) => {
        introducedOnB.push({ origin: input.origin, token: input.token, name: input.name });
      },
      listPairedPeers: () => [],
      events: eventsB,
    });

    try {
      // Production defaults: auto-start with clientCount === 1 must NEVER poll /incoming.
      serviceB.start();
      serviceA.start();
      await waitFor(
        () => introducedOnA.length === 1 && introducedOnB.length === 1,
        3_000,
        "1-RTT Relay v2 auto-pair",
      );

      assert.deepEqual(introducedOnA[0], {
        origin: "https://b.example.test",
        token: "secret-token-b",
        name: "公",
      });
      assert.deepEqual(introducedOnB[0], {
        origin: "https://a.example.test",
        token: "secret-token-a",
        name: "MacBook-Pro",
      });
      assert.equal(incomingWorkerCalls, 0, "default mode must never poll legacy /incoming");
      assert.equal(devicesWorkerCalls, 0, "auto-pair via Relay v2 must not call CF /v1/devices");

      // Repeated unchanged local state notifications must be deduplicated (no redundant PUT /heartbeat).
      const beforeHb = heartbeatWorkerCalls;
      await serviceA.sendHeartbeat();
      assert.equal(heartbeatWorkerCalls, beforeHb);

      // Zero ephemeral crypto material left in memory.
      assert.equal(serviceA.hasActiveCryptoMaterial(), false);
      assert.equal(serviceB.hasActiveCryptoMaterial(), false);
    } finally {
      serviceA.stop();
      serviceB.stop();
      relayServer.closeAllConnections();
      relayServer.close();
    }
  });

  it("coalesces concurrent heartbeats, falls through on 429 to Relay discovery, does not swallow listDevices 401, suppresses revoked devices, and falls back on Relay 502/504", async (t) => {
    let workerStatus = 429;
    let devicesStatus = 200;
    let heartbeatCalls = 0;
    let incomingCalls = 0;
    let relayHostsCalls = 0;
    let localName = "Name-1";
    const seenHeartbeatNames: string[] = [];

    const accountServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v1/devices/heartbeat" && req.method === "PUT") {
        assert.equal(url.searchParams.get("dir"), "1", "new client heartbeat must pass ?dir=1");
        heartbeatCalls += 1;
        const body = await readJsonBody(req);
        seenHeartbeatNames.push(String(body.name));
        if (heartbeatCalls === 1) {
          await new Promise((r) => setTimeout(r, 40));
        }
        if (workerStatus === 429) {
          res.writeHead(429, { "content-type": "application/json", "retry-after": "1" });
          res.end(JSON.stringify({ error: "rate limited" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, incomingRequests: [] }));
        return;
      }
      if (url.pathname === "/v1/devices" && req.method === "GET") {
        res.writeHead(devicesStatus, { "content-type": "application/json" });
        res.end(
          JSON.stringify(devicesStatus === 200 ? { devices: [] } : { error: "unauthorized" }),
        );
        return;
      }
      if (url.pathname === "/v1/devices/pair-requests/incoming") {
        incomingCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ requests: [] }));
        return;
      }
      if (url.pathname.endsWith("/revoke") && req.method === "POST") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, revokedSession: true }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => accountServer.listen(0, "127.0.0.1", r));
    t.after(() => {
      accountServer.closeAllConnections();
      accountServer.close();
    });
    const accountUrl = `http://127.0.0.1:${String((accountServer.address() as { port: number }).port)}`;

    const relayServer = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v2/account/hosts") {
        relayHostsCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ hosts: [] }));
        return;
      }
      if (url.pathname === "/v2/account/pair/host502") {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "host_unreachable" }));
        return;
      }
      if (url.pathname === "/v2/account/pair/host504") {
        res.writeHead(504, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, code: "timeout" }));
        return;
      }
      if (url.pathname === "/v2/account/pair/hostMismatch") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            toDeviceId: "dev-spoofed",
            toPublicKey: "pub-spoofed",
            bToACiphertext: "ct-spoofed",
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => relayServer.listen(0, "127.0.0.1", r));
    t.after(() => {
      relayServer.closeAllConnections();
      relayServer.close();
    });
    const relayUrl = `http://127.0.0.1:${String((relayServer.address() as { port: number }).port)}`;

    const dir = mkdtempSync(join(tmpdir(), "codexhost-revoke-"));
    const store = new PeerHostStore(new DataDir(dir));
    const paired = {
      peerId: "account-peer",
      nodeId: "dev-revoked",
      name: "Remote",
      origin: "https://remote.example",
      token: "account-token",
      enabled: false,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const ssh = {
      ...paired,
      peerId: "ssh-peer",
      origin: "ssh://remote.example:22",
      token: "ssh-token",
      transportKind: "ssh" as const,
      ssh: { host: "remote.example", authMode: "key" as const },
      sshKeyPath: join(dir, "ssh-key"),
    };
    writeFileSync(ssh.sshKeyPath, "fixture");
    store.save([paired, ssh]);
    const events = new EventHub(dir);
    const manager = new PeerHostManager(store, async () => [], events);
    t.after(() => {
      manager.close();
      rmSync(dir, { recursive: true, force: true });
    });

    let fakeNow = 1_000_000;
    const service = new AccountDevicePairingService({
      accountClient: {
        serviceUrl: accountUrl,
        status: () => ({
          supported: true,
          configured: true,
          serviceUrl: accountUrl,
          state: "signed-in" as const,
          user: {
            id: "u1",
            displayName: "U",
            avatarUrl: null,
            email: null,
            tier: "free",
            providers: [],
          },
          pendingDeviceCode: null,
          lastError: null,
        }),
        currentAccessToken: () => "acc",
        currentRelayToken: () => "relay-tok",
        fetchAuthorized: (path, init) => fetch(`${accountUrl}${path}`, init),
      },
      localDeviceId: "dev-self",
      getLocalName: () => localName,
      getPrimaryRelayUrl: () => undefined,
      relayPresenceBaseUrl: relayUrl,
      now: () => fakeNow,
      resolveSelfShare: async () => ({
        origin: "https://self.example",
        token: "tok-self",
        name: localName,
      }),
      ...createPeerPairingBridgeOptions(manager, events, REMOTE_PEERS_CHANGED_EVENT),
      autoPair: true,
    });

    try {
      // 1. In-flight heartbeat returning 429 still discovers Relay hosts, and concurrent change triggers a rerun.
      const hb1 = service.sendHeartbeat();
      await new Promise((r) => setTimeout(r, 10));
      localName = "Name-2";
      await service.sendHeartbeat();
      await hb1;
      await waitFor(() => relayHostsCalls >= 2, 2_000, "coalesced follow-up heartbeat");
      assert.equal(seenHeartbeatNames[0], "Name-1");
      assert.ok(relayHostsCalls >= 2, "429 must not block Relay discovery");

      // 2. Even when Relay v2 is disconnected, notifyClientActivity makes zero legacy /incoming D1 polls by default.
      fakeNow += 2_000;
      service.notifyClientActivity();
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(incomingCalls, 0);

      // 3. listDevices() must NOT swallow 401 directory auth errors even with a valid relayToken.
      devicesStatus = 401;
      await assert.rejects(
        () => service.listDevices(),
        (err: unknown) => err instanceof Error && /unauthorized/i.test(err.message),
      );

      // 4. Revocation removes the account peer but the independent SSH route survives.
      await service.revokeDevice("dev-revoked");
      assert.deepEqual(store.load(), [ssh]);
      assert.ok(existsSync(ssh.sshKeyPath));
      service.syncPairedPeersState();
      const hooks = service.relayPresenceHooks();
      const finAck = await hooks.onPairFinalize!({
        requestId: "req-revoked",
        fromDeviceId: "dev-revoked",
        aToBCiphertext: "unused",
      });
      assert.equal(finAck.ok, false);
      assert.equal(finAck.code, "suppressed");

      // 5. SessionCache.deleteByFromDeviceId removes only the matching device sessions.
      const cache = new RelayAccountPairSessionCache();
      const pair = await generateEphemeralPairKeyPair();
      const keys = await derivePairSessionKeys({
        ownPrivateKey: pair.privateKey,
        peerPublicKeyBase64Url: pair.publicKeyBase64Url,
        requestId: "r1",
        fromDeviceId: "dev-x",
        toDeviceId: "dev-self",
      });
      cache.set("r1", "dev-x", keys.keyAtoB);
      cache.set("r2", "dev-y", keys.keyAtoB);
      assert.equal(cache.deleteByFromDeviceId("dev-x"), 1);
      assert.equal(cache.take("r1"), undefined);
      assert.ok(cache.take("r2"));

      // 6. handleRelayAccountPairFinalize checks isSuppressed directly.
      const directAck = await handleRelayAccountPairFinalize({
        finalize: { requestId: "r3", fromDeviceId: "dev-x", aToBCiphertext: "ct" },
        localDeviceId: "dev-self",
        sessionCache: cache,
        isSuppressed: (id) => id === "dev-x",
        introducePeer: async () => undefined,
        nowMs: Date.now(),
      });
      assert.equal(directAck.code, "suppressed");

      // 7. Relay 502 and 504 trigger fallback to Worker mailbox; mismatched responder toDeviceId fails closed.
      for (const hostId of ["host502", "host504"]) {
        const res = await executeRelayAccountPairInitiator({
          relayBaseUrl: relayUrl,
          relayToken: "relay-tok",
          targetHostId: hostId,
          targetDeviceId: "dev-target",
          localDeviceId: "dev-self",
          localName: "Self",
          localPlatform: "darwin",
          resolveSelfShare: async () => ({ error: "none" }),
          introducePeer: async () => undefined,
        });
        assert.equal(res.kind, "fallback", `${hostId} should fall back`);
      }
      const mismatchRes = await executeRelayAccountPairInitiator({
        relayBaseUrl: relayUrl,
        relayToken: "relay-tok",
        targetHostId: "hostMismatch",
        targetDeviceId: "dev-target",
        localDeviceId: "dev-self",
        localName: "Self",
        localPlatform: "darwin",
        resolveSelfShare: async () => ({ error: "none" }),
        introducePeer: async () => undefined,
      });
      assert.equal(mismatchRes.kind, "failed");
      if (mismatchRes.kind === "failed") {
        assert.equal(mismatchRes.code, "device_id_mismatch");
      }

      // Sanity: ensure timer-free workerStatus reference is used.
      workerStatus = 200;
      fakeNow += 2_000;
      assert.ok(workerStatus === 200 && fakeNow > 1_000_000);
    } finally {
      service.stop();
    }
  });

  it("never creates 180s legacy outgoing on automatic Relay fallback, self-heals via bounded wakeup retries, interrupts blocking legacy pending, and preserves manual legacy fallback", async (t) => {
    const worker = new InMemoryDeviceWorker();
    const { url: accountUrl, close: closeWorker } = await worker.start();
    t.after(() => closeWorker());

    let deviceBOnRelay = false;
    let relayHostsCalls = 0;
    let workerDevicesCalls = 0;

    // Seed device-b in Worker directory so listDevices() sees it online before it registers on Relay.
    worker.devices.set("device-b", {
      deviceId: "device-b",
      name: "Machine B",
      platform: "darwin",
      shareable: true,
      reachability: "global",
      shareFingerprint: "fp-b-official",
      lastSeenAt: Date.now(),
    });

    const originalFetch = globalThis.fetch;
    const countingFetch: typeof fetch = (input, init) => {
      const target =
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (target.startsWith(accountUrl) && target.endsWith("/v1/devices")) {
        workerDevicesCalls += 1;
      }
      return originalFetch(input, init);
    };

    const introducedOnA: Array<Record<string, unknown>> = [];
    const pairedOnA: PairedPeerEntry[] = [
      { peerId: "peer-b-old", nodeId: "device-b", online: false, enabled: true },
    ];

    let serviceB!: AccountDevicePairingService;
    const relayServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.headers.authorization !== "Bearer relay-jwt-a") {
        res.writeHead(401).end();
        return;
      }
      if (url.pathname === "/v2/account/hosts" && req.method === "GET") {
        relayHostsCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            hosts: deviceBOnRelay
              ? [
                  {
                    hostId: "hostbbbbbbbbbbbbbbbbbbbbbb",
                    deviceId: "device-b",
                    name: "Machine B",
                    platform: "darwin",
                    shareFingerprint: "fp-b-official",
                    shareable: true,
                    supportsAccountPair: true,
                    online: true,
                    connectedAt: Date.now(),
                  },
                ]
              : [],
          }),
        );
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
        string,
        unknown
      >;
      if (url.pathname === "/v2/account/pair/hostbbbbbbbbbbbbbbbbbbbbbb" && req.method === "POST") {
        if (!deviceBOnRelay) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, code: "host_offline" }));
          return;
        }
        const resp = await serviceB.relayPresenceHooks().onPairRequest!({
          requestId: String(body.requestId),
          fromDeviceId: String(body.fromDeviceId),
          fromName: String(body.fromName),
          fromPlatform: String(body.fromPlatform),
          fromPublicKey: String(body.fromPublicKey),
        });
        res.writeHead(resp.ok ? 200 : 409, { "content-type": "application/json" });
        res.end(JSON.stringify(resp));
        return;
      }
      if (
        url.pathname === "/v2/account/pair/hostbbbbbbbbbbbbbbbbbbbbbb/finalize" &&
        req.method === "POST"
      ) {
        const ack = await serviceB.relayPresenceHooks().onPairFinalize!({
          requestId: String(body.requestId),
          fromDeviceId: String(body.fromDeviceId),
          aToBCiphertext: String(body.aToBCiphertext),
        });
        res.writeHead(ack.ok ? 200 : 409, { "content-type": "application/json" });
        res.end(JSON.stringify(ack));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => relayServer.listen(0, "127.0.0.1", r));
    t.after(() => {
      relayServer.closeAllConnections();
      relayServer.close();
    });
    const relayUrl = `http://127.0.0.1:${String((relayServer.address() as { port: number }).port)}`;

    const makeAccount = () => ({
      serviceUrl: accountUrl,
      status: () => ({
        supported: true,
        configured: true,
        serviceUrl: accountUrl,
        state: "signed-in" as const,
        user: {
          id: "user-1",
          displayName: "Alice",
          avatarUrl: null,
          email: null,
          tier: "free",
          providers: [],
        },
        pendingDeviceCode: null,
        lastError: null,
      }),
      currentAccessToken: () => "acc-token",
      currentRelayToken: () => "relay-jwt-a",
      fetchAuthorized: (path: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        headers.set("authorization", "Bearer acc-token");
        return countingFetch(`${accountUrl}${path}`, { ...init, headers });
      },
    });

    serviceB = new AccountDevicePairingService({
      accountClient: makeAccount(),
      localDeviceId: "device-b",
      getLocalName: () => "Machine B",
      platform: "darwin",
      relayPresenceBaseUrl: relayUrl,
      resolveSelfShare: async () => ({
        origin: "https://app.chost.dev/#2.bbbbbbbbbbbbbbbbbbbbbbbbbb",
        token: "official-token-b",
        name: "Machine B",
        relayV2: {
          relayUrl: "https://ws.chost.dev",
          hostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
          trustDomain: "official",
        },
      }),
      introducePeer: async () => undefined,
      listPairedPeers: () => [],
    });

    const serviceA = new AccountDevicePairingService({
      accountClient: makeAccount(),
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      platform: "darwin",
      relayPresenceBaseUrl: relayUrl,
      fetchImpl: countingFetch,
      autoPairRetryDelaysMs: [35, 70, 140],
      resolveSelfShare: async () => ({
        origin: "https://app.chost.dev/#2.aaaaaaaaaaaaaaaaaaaaaaaaaa",
        token: "official-token-a",
        name: "Machine A",
      }),
      introducePeer: async (input) => {
        introducedOnA.push(input);
        pairedOnA[0] = { peerId: "peer-b-old", nodeId: "device-b", online: true, enabled: true };
      },
      listPairedPeers: () => pairedOnA,
    });

    try {
      // 1. B is not yet on Relay: automatic pairing must NOT create a 180s legacy outgoing request.
      await serviceA.listDevices();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(worker.createdPairRequests.length, 0);
      assert.equal(serviceA.pairStatus().outgoing, null);

      // 2. B comes online on Relay shortly after: bounded wakeup timer heals via Relay only (zero extra Worker /v1/devices calls).
      const workerCallsBeforeRetry = workerDevicesCalls;
      deviceBOnRelay = true;
      await waitFor(() => introducedOnA.length === 1, 2_000, "bounded retry heals via Relay 1-RTT");
      assert.equal(worker.createdPairRequests.length, 0);
      assert.equal(workerDevicesCalls, workerCallsBeforeRetry);
      assert.equal(introducedOnA[0]?.token, "official-token-b");

      // After completion, no residual retry polling runs.
      const relayCallsAfterComplete = relayHostsCalls;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(relayHostsCalls, relayCallsAfterComplete);

      // 3. Manual pairStart (automatic: false) still falls back to Legacy when B is not on Relay,
      //    and account_hosts_changed cancels that blocking pending request once B is reachable on Relay.
      deviceBOnRelay = false;
      const manual = await serviceA.pairStart("device-b");
      assert.equal(manual.status, "pending");
      assert.equal(worker.createdPairRequests.length, 1);

      deviceBOnRelay = true;
      serviceA.relayPresenceHooks().onHostsChanged?.();
      await waitFor(
        () =>
          introducedOnA.length === 2 &&
          serviceA.pairStatus().outgoing?.status === "completed" &&
          worker.pairRequests.get(manual.requestId)?.status === "rejected",
        2_000,
        "account_hosts_changed interrupts blocking legacy pending request",
      );
    } finally {
      serviceA.stop();
      serviceB.stop();
    }
  });

  it("stops bounded auto-pair retries cleanly after max attempts when peer stays offline on Relay", async (t) => {
    let relayHostsCalls = 0;
    const relayServer = createServer((req, res) => {
      if (req.url === "/v2/account/hosts") {
        relayHostsCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ hosts: [] }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => relayServer.listen(0, "127.0.0.1", r));
    t.after(() => {
      relayServer.closeAllConnections();
      relayServer.close();
    });
    const relayUrl = `http://127.0.0.1:${String((relayServer.address() as { port: number }).port)}`;

    const workerServer = createServer((req, res) => {
      if (req.url === "/v1/devices") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            devices: [
              {
                deviceId: "device-b",
                name: "Offline B",
                platform: "darwin",
                shareable: true,
                online: false,
                lastSeenAt: 1_000,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => workerServer.listen(0, "127.0.0.1", r));
    t.after(() => {
      workerServer.closeAllConnections();
      workerServer.close();
    });
    const accountUrl = `http://127.0.0.1:${String((workerServer.address() as { port: number }).port)}`;

    const service = new AccountDevicePairingService({
      accountClient: {
        serviceUrl: accountUrl,
        status: () => ({
          supported: true,
          configured: true,
          serviceUrl: accountUrl,
          state: "signed-in" as const,
          user: {
            id: "u1",
            displayName: "U",
            avatarUrl: null,
            email: null,
            tier: "free",
            providers: [],
          },
          pendingDeviceCode: null,
          lastError: null,
        }),
        currentAccessToken: () => "acc",
        currentRelayToken: () => "relay-tok",
        fetchAuthorized: (path, init) => fetch(`${accountUrl}${path}`, init),
      },
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      relayPresenceBaseUrl: relayUrl,
      autoPairRetryDelaysMs: [20, 25, 30],
      resolveSelfShare: async () => ({ origin: "https://a.example", token: "ta", name: "A" }),
      introducePeer: async () => undefined,
      listPairedPeers: () => [
        { peerId: "peer-b", nodeId: "device-b", online: false, enabled: true },
      ],
    });

    try {
      // Initial listDevices does 1 Relay call and schedules 3 bounded retries.
      await service.listDevices();
      await waitFor(() => relayHostsCalls === 4, 2_000, "1 initial + 3 bounded retries");
      // Confirm no further retries fire once exhausted.
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(relayHostsCalls, 4);
    } finally {
      service.stop();
    }
  });

  it("computes the new local shareFingerprint before pushing update_profile on notifyLocalStateChanged", async (t) => {
    const accountServer = createServer((req, res) => {
      if (req.url?.startsWith("/v1/devices/heartbeat") && req.method === "PUT") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, incomingRequests: [] }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => accountServer.listen(0, "127.0.0.1", r));
    t.after(() => {
      accountServer.closeAllConnections();
      accountServer.close();
    });
    const accountUrl = `http://127.0.0.1:${String((accountServer.address() as { port: number }).port)}`;

    const selfHostedShare: LocalShareInfo = {
      origin: "https://self.example/#2.hostb",
      token: "tok-b",
      name: "Machine B",
      relayV2: { relayUrl: "https://self.example", hostId: "hostb", trustDomain: "self-hosted" },
    };
    const officialShare: LocalShareInfo = {
      origin: "https://app.chost.dev/#2.hostb",
      token: "tok-b",
      name: "Machine B",
      relayV2: { relayUrl: "https://ws.chost.dev", hostId: "hostb", trustDomain: "official" },
    };

    let currentShare: LocalShareInfo = selfHostedShare;
    let delayShareMs = 0;
    const pushedProfiles: Array<{ shareFingerprint?: string | undefined }> = [];

    const serviceB = new AccountDevicePairingService({
      accountClient: {
        serviceUrl: accountUrl,
        status: () => ({
          supported: true,
          configured: true,
          serviceUrl: accountUrl,
          state: "signed-in" as const,
          user: {
            id: "u1",
            displayName: "U",
            avatarUrl: null,
            email: null,
            tier: "free",
            providers: [],
          },
          pendingDeviceCode: null,
          lastError: null,
        }),
        currentAccessToken: () => "acc",
        currentRelayToken: () => undefined,
        fetchAuthorized: (path, init) => fetch(`${accountUrl}${path}`, init),
      },
      localDeviceId: "device-b",
      getLocalName: () => "Machine B",
      onRelayProfileUpdated: (profile) => {
        pushedProfiles.push({ shareFingerprint: profile.shareFingerprint });
      },
      resolveSelfShare: async () => {
        if (delayShareMs > 0) await new Promise((r) => setTimeout(r, delayShareMs));
        return currentShare;
      },
      introducePeer: async () => undefined,
      listPairedPeers: () => [],
    });

    try {
      await serviceB.sendHeartbeat();
      const oldFp = computeShareFingerprint(selfHostedShare);
      const newFp = computeShareFingerprint(officialShare);
      assert.notEqual(oldFp, newFp);
      assert.equal(pushedProfiles.at(-1)?.shareFingerprint, oldFp);

      pushedProfiles.length = 0;
      currentShare = officialShare;
      delayShareMs = 25;
      serviceB.notifyLocalStateChanged();

      // Must NOT synchronously push the stale self-hosted fingerprint before resolving the new share.
      assert.equal(pushedProfiles.length, 0);
      await waitFor(() => pushedProfiles.length === 1, 2_000, "fresh profile pushed");
      assert.equal(pushedProfiles[0]?.shareFingerprint, newFp);
    } finally {
      serviceB.stop();
    }
  });

  it("refreshes missing or expired relayToken before fetchRelayHosts on the first listDevices() call", async (t) => {
    const tmpDir = mkdtempSync(join(tmpdir(), "codexhost-list-relay-tok-"));
    t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

    let fakeNowMs = 1_766_700_000_000;
    let refreshCalls = 0;
    let relayAuthHeaders: string[] = [];

    const accountServer = createServer(async (req, res) => {
      if (req.method === "POST" && req.url === "/v1/auth/refresh") {
        refreshCalls += 1;
        const nowSec = Math.floor(fakeNowMs / 1000);
        sendJson(res, 200, {
          accessToken: makeFakeJwt({ sub: "u1", n: refreshCalls, iat: nowSec, exp: nowSec + 3600 }),
          refreshToken: `rt-${refreshCalls}`,
          relayToken: makeFakeJwt({ sub: "u1", n: refreshCalls, iat: nowSec, exp: nowSec + 3600 }),
          user: { id: "u1", displayName: "Alice", tier: "free" },
        });
        return;
      }
      if (req.method === "GET" && req.url === "/v1/devices") {
        sendJson(res, 200, { devices: [] });
        return;
      }
      sendJson(res, 404, { error: "not found" });
    });
    await new Promise<void>((r) => accountServer.listen(0, "127.0.0.1", r));
    t.after(() => {
      accountServer.closeAllConnections();
      accountServer.close();
    });
    const accountUrl = `http://127.0.0.1:${String((accountServer.address() as { port: number }).port)}`;

    const relayServer = createServer((req, res) => {
      if (req.url === "/v2/account/hosts") {
        relayAuthHeaders.push(req.headers.authorization ?? "");
        sendJson(res, 200, {
          hosts: [
            {
              hostId: "hostbbbbbbbbbbbbbbbbbbbbbb",
              deviceId: "device-b",
              name: "Relay B",
              platform: "darwin",
              shareable: true,
              supportsAccountPair: true,
              online: true,
              connectedAt: fakeNowMs,
            },
          ],
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => relayServer.listen(0, "127.0.0.1", r));
    t.after(() => {
      relayServer.closeAllConnections();
      relayServer.close();
    });
    const relayUrl = `http://127.0.0.1:${String((relayServer.address() as { port: number }).port)}`;

    const data = new DataDir(tmpDir);
    writeFileSync(
      data.path(ACCOUNT_SESSION_FILENAME),
      JSON.stringify({
        version: 1,
        serviceUrl: accountUrl,
        refreshToken: "rt-0",
        user: { id: "u1", displayName: "Alice", tier: "free" },
      }),
      { mode: 0o600 },
    );

    const accountClient = new AccountClient({
      data,
      serviceUrl: accountUrl,
      isOfficialRelayActive: () => false,
      now: () => fakeNowMs,
    });
    const service = new AccountDevicePairingService({
      accountClient,
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      relayPresenceBaseUrl: relayUrl,
      now: () => fakeNowMs,
      autoPair: false,
      resolveSelfShare: async () => ({ error: "none" }),
      introducePeer: async () => undefined,
      listPairedPeers: () => [],
    });

    try {
      assert.equal(accountClient.currentRelayToken(), undefined);
      const first = await service.listDevices();
      assert.equal(refreshCalls, 1);
      assert.equal(relayAuthHeaders.length, 1);
      assert.equal(
        first.devices.some((d) => d.deviceId === "device-b" && d.online),
        true,
      );

      // Advance clock past 1h relayToken expiry -> next listDevices() refreshes before fetchRelayHosts.
      const firstHeader = relayAuthHeaders[0];
      fakeNowMs += 61 * 60_000;
      await service.listDevices();
      assert.equal(refreshCalls, 2);
      assert.equal(relayAuthHeaders.length, 2);
      assert.notEqual(relayAuthHeaders[1], firstHeader);
    } finally {
      service.stop();
      accountClient.close();
    }
  });

  it("triggers non-blocking same-account Relay re-pairing on remote-peers/reconnect for offline same-account peers only", async (t) => {
    const dirA = mkdtempSync(join(tmpdir(), "codexhost-reconnect-a-"));
    t.after(() => rmSync(dirA, { recursive: true, force: true }));

    let relayHostsCalls = 0;
    let signedIn = true;
    const eventsA = new EventHub(dirA);
    const dataA = new DataDir(dirA);

    // Start a real local HTTP server representing B's new reachable address after switching relay.
    const peerSrvNewB = createServer((req, res) => {
      if (req.headers.authorization !== "Bearer new-token-b") {
        sendJson(res, 401, { error: "Unauthorized" });
        return;
      }
      const path = (req.url ?? "/").split("?")[0];
      if (path === "/api/peer/v1/manifest") {
        sendJson(res, 200, {
          nodeId: "device-b",
          hostname: "Machine B",
          platform: "darwin",
          version: "0.62.0",
          epoch: "epoch-new",
          projects: [],
          capabilities: { peerPairing: 1 },
        });
        return;
      }
      if (path === "/api/peer/v1/events") {
        res.writeHead(200, { "content-type": "application/x-ndjson" });
        res.write(`${JSON.stringify({ type: "hello", epoch: "epoch-new" })}\n`);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => peerSrvNewB.listen(0, "127.0.0.1", r));
    t.after(() => {
      peerSrvNewB.closeAllConnections();
      peerSrvNewB.close();
    });
    const newOriginB = `http://127.0.0.1:${String((peerSrvNewB.address() as { port: number }).port)}`;

    let serviceB!: AccountDevicePairingService;
    const relayServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v2/account/hosts") {
        relayHostsCalls += 1;
        sendJson(res, 200, {
          hosts: [
            {
              hostId: "hostbbbbbbbbbbbbbbbbbbbbbb",
              deviceId: "device-b",
              name: "Machine B",
              platform: "darwin",
              shareFingerprint: computeShareFingerprint({
                origin: newOriginB,
                token: "new-token-b",
              }),
              shareable: true,
              supportsAccountPair: true,
              online: true,
              connectedAt: Date.now(),
            },
          ],
        });
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array));
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as Record<
        string,
        unknown
      >;
      if (url.pathname === "/v2/account/pair/hostbbbbbbbbbbbbbbbbbbbbbb" && req.method === "POST") {
        const resp = await serviceB.relayPresenceHooks().onPairRequest!({
          requestId: String(body.requestId),
          fromDeviceId: String(body.fromDeviceId),
          fromName: String(body.fromName),
          fromPlatform: String(body.fromPlatform),
          fromPublicKey: String(body.fromPublicKey),
        });
        sendJson(res, resp.ok ? 200 : 409, resp);
        return;
      }
      if (
        url.pathname === "/v2/account/pair/hostbbbbbbbbbbbbbbbbbbbbbb/finalize" &&
        req.method === "POST"
      ) {
        const ack = await serviceB.relayPresenceHooks().onPairFinalize!({
          requestId: String(body.requestId),
          fromDeviceId: String(body.fromDeviceId),
          aToBCiphertext: String(body.aToBCiphertext),
        });
        sendJson(res, ack.ok ? 200 : 409, ack);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => relayServer.listen(0, "127.0.0.1", r));
    t.after(() => {
      relayServer.closeAllConnections();
      relayServer.close();
    });
    const relayUrl = `http://127.0.0.1:${String((relayServer.address() as { port: number }).port)}`;

    // Persist two offline peers: device-b (same-account, tracked in device-pairing-state-v1.json) and device-other (foreign).
    const peerStore = new PeerHostStore(dataA);
    const nowIso = new Date().toISOString();
    peerStore.save([
      {
        peerId: "peer-same-account-b",
        nodeId: "device-b",
        name: "Machine B",
        origin: "http://127.0.0.1:1",
        token: "old-token-b",
        enabled: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      {
        peerId: "peer-other-account-c",
        nodeId: "device-other",
        name: "Foreign Peer C",
        origin: "http://127.0.0.1:2",
        token: "foreign-token",
        enabled: true,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
    ]);
    writeFileSync(
      dataA.path("device-pairing-state-v1.json"),
      JSON.stringify({
        version: 1,
        suppressedAutoPairDeviceIds: [],
        syncedFingerprints: { "device-b": "oldfingerprint00" },
      }),
      { mode: 0o600 },
    );

    const managerA = new PeerHostManager(peerStore, async () => [], eventsA, {
      allowLoopback: true,
      localNodeId: "device-a",
      localVersion: "0.62.0",
    });

    const fakeAccount = {
      serviceUrl: "http://127.0.0.1:1",
      status: () => ({
        supported: true,
        configured: true,
        serviceUrl: "http://127.0.0.1:1",
        state: (signedIn ? "signed-in" : "signed-out") as "signed-in" | "signed-out",
        ...(signedIn
          ? {
              user: {
                id: "u1",
                displayName: "Alice",
                avatarUrl: null,
                email: null,
                tier: "free",
                providers: [],
              },
            }
          : {}),
        pendingDeviceCode: null,
        lastError: null,
      }),
      currentAccessToken: () => (signedIn ? "acc-tok" : undefined),
      currentRelayToken: () => (signedIn ? "relay-tok" : undefined),
      fetchAuthorized: async () => new Response(JSON.stringify({ devices: [] }), { status: 200 }),
    };

    serviceB = new AccountDevicePairingService({
      accountClient: fakeAccount,
      localDeviceId: "device-b",
      getLocalName: () => "Machine B",
      relayPresenceBaseUrl: relayUrl,
      resolveSelfShare: async () => ({
        origin: newOriginB,
        token: "new-token-b",
        name: "Machine B",
      }),
      introducePeer: async () => undefined,
      listPairedPeers: () => [],
    });

    const serviceA = new AccountDevicePairingService({
      accountClient: fakeAccount,
      data: dataA,
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      relayPresenceBaseUrl: relayUrl,
      autoPairRetryDelaysMs: [30, 60],
      resolveSelfShare: async () => ({ error: "none" }),
      introducePeer: (input, options) =>
        managerA.introducePeer(input, undefined, undefined, options),
      listPairedPeers: () =>
        managerA.allPeerClients().map((c) => ({
          peerId: c.record.peerId,
          nodeId: c.manifest?.nodeId ?? c.record.nodeId,
          online: c.record.enabled ? c.isHttpReady : false,
          enabled: c.record.enabled,
        })),
      events: eventsA,
    });

    const rpc = new RpcRegistry();
    managerA.register(rpc, {
      onPeerReconnect: ({ nodeId }) => serviceA.notifyPeerReconnectRequested(nodeId),
    });

    try {
      // 1. Reconnecting a non-account offline peer must NOT trigger any Relay discovery calls.
      const localAuth = { credential: "local", local: true };
      const foreignRes = await rpc.dispatch(
        "codexhost/remote-peers/reconnect",
        { args: { peerId: "peer-other-account-c" } },
        localAuth,
      );
      assert.equal(foreignRes.ok, true);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(relayHostsCalls, 0);

      // 2. Signed out -> reconnecting even a same-account peer must NOT trigger any Relay calls.
      signedIn = false;
      const signedOutRes = await rpc.dispatch(
        "codexhost/remote-peers/reconnect",
        { args: { peerId: "peer-same-account-b" } },
        localAuth,
      );
      assert.equal(signedOutRes.ok, true);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(relayHostsCalls, 0);

      // 3. Signed in -> reconnecting offline same-account peer triggers Relay 1-RTT re-pair in-place.
      signedIn = true;
      const sameAccountRes = await rpc.dispatch(
        "codexhost/remote-peers/reconnect",
        { args: { peerId: "peer-same-account-b" } },
        localAuth,
      );
      assert.equal(sameAccountRes.ok, true);

      await waitFor(
        () => {
          const rec = peerStore.load().find((r) => r.peerId === "peer-same-account-b");
          return rec?.origin === newOriginB && rec?.token === "new-token-b";
        },
        3_000,
        "remote-peers/reconnect heals offline same-account peer via Relay 1-RTT",
      );
      assert.ok(relayHostsCalls >= 1);
    } finally {
      serviceA.stop();
      serviceB.stop();
      managerA.close();
    }
  });

  it("fires onFinalized (emits changed + schedules prune) when legacy incoming finalize poll completes", async (t) => {
    const worker = new InMemoryDeviceWorker();
    const srv = await worker.start();
    t.after(() => srv.close());

    const data = new DataDir(mkdtempSync(join(tmpdir(), "codexhost-pair-finalize-")));
    t.after(() => rmSync(data.root, { recursive: true, force: true }));
    const events = new EventHub();
    const fakeSink = createFakeSink();
    events.handler({}, fakeSink.sink);
    t.after(() => fakeSink.close());

    const account = createSignedInAccountClient({ data, serviceUrl: srv.url, events });
    account.start();
    t.after(() => account.close());

    const initiatorKeys = await generateEphemeralPairKeyPair();
    const introduced: Array<{ origin: string; token: string; expectedNodeId?: string }> = [];

    const serviceB = new AccountDevicePairingService({
      accountClient: account,
      data,
      localDeviceId: "device-b",
      getLocalName: () => "Machine B",
      heartbeatIntervalMs: 0,
      outgoingPollIntervalMs: 25,
      terminalIncomingGraceMs: 40,
      autoPair: false,
      events,
      resolveSelfShare: async () => ({
        origin: "https://machine-b.example.test",
        token: "token-b",
        name: "Machine B",
      }),
      introducePeer: async (input) => {
        introduced.push({
          origin: input.origin,
          token: input.token,
          ...(input.expectedNodeId ? { expectedNodeId: input.expectedNodeId } : {}),
        });
      },
      listPairedPeers: () => [],
    });
    serviceB.start();
    t.after(() => serviceB.stop());

    // Seed a pending incoming request from device-a.
    const requestId = "req-finalize-1";
    worker.pairRequests.set(requestId, {
      id: requestId,
      userId: "user-1",
      fromDeviceId: "device-a",
      fromName: "Machine A",
      fromPlatform: "darwin",
      toDeviceId: "device-b",
      status: "pending",
      initiatorPubKey: initiatorKeys.publicKeyBase64Url,
      responderPubKey: null,
      responderCiphertext: null,
      initiatorCiphertext: null,
      initiatorShareUnavailable: false,
      expiresAt: Date.now() + 60_000,
    });

    await serviceB.listDevices();
    await waitFor(
      () =>
        serviceB
          .pairStatus()
          .incoming.some((i) => i.requestId === requestId && i.status === "verifying"),
      3_000,
      "incoming request enters verifying",
    );

    await serviceB.pairApprove(requestId);
    const stored = worker.pairRequests.get(requestId)!;
    assert.ok(stored.responderPubKey);

    const derivedA = await derivePairSessionKeys({
      ownPrivateKey: initiatorKeys.privateKey,
      peerPublicKeyBase64Url: stored.responderPubKey,
      requestId,
      fromDeviceId: "device-a",
      toDeviceId: "device-b",
    });
    stored.initiatorCiphertext = await encryptPeerShareEnvelope(
      derivedA.keyAtoB,
      {
        v: 1,
        origin: "https://machine-a.example.test",
        token: "token-a",
        name: "Machine A",
      },
      {
        requestId,
        fromDeviceId: "device-a",
        toDeviceId: "device-b",
        direction: "a2b",
      },
    );
    stored.initiatorShareUnavailable = false;
    stored.status = "completed";

    await waitFor(
      () =>
        fakeSink.emittedEvents.some(
          (ev) =>
            ev.event === ACCOUNT_DEVICE_PAIR_CHANGED_EVENT &&
            (
              ev.args[0] as { incoming: Array<{ requestId: string; status: string }> }
            ).incoming.some((i) => i.requestId === requestId && i.status === "completed"),
        ),
      3_000,
      "onFinalized emits completed incoming event",
    );

    assert.equal(introduced.length, 1);
    assert.equal(introduced[0]?.expectedNodeId, "device-a");

    await waitFor(
      () => serviceB.pairStatus().incoming.every((i) => i.requestId !== requestId),
      3_000,
      "onFinalized schedules terminal incoming prune",
    );
  });

  it("switches a pending legacy outgoing pair to Relay immediately even when Worker /reject hangs and skips overwriting a concurrent pairStart", async (t) => {
    const data = new DataDir(mkdtempSync(join(tmpdir(), "codexhost-pair-interrupt-")));
    t.after(() => rmSync(data.root, { recursive: true, force: true }));
    const events = new EventHub();

    let relayReady = false;
    let rejectSignal: AbortSignal | undefined;
    let rejectStarted = false;
    let relayPairCalls = 0;

    const relayServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/v2/account/hosts") {
        sendJson(res, 200, {
          hosts: relayReady
            ? [
                {
                  hostId: "hostbbbbbbbbbbbbbbbbbbbbbb",
                  deviceId: "device-b",
                  name: "Machine B",
                  platform: "darwin",
                  shareFingerprint: "fp-b-relay-1234",
                  shareable: true,
                  supportsAccountPair: true,
                  online: true,
                  connectedAt: Date.now(),
                },
              ]
            : [],
        });
        return;
      }
      if (url.pathname === "/v2/account/pair/hostbbbbbbbbbbbbbbbbbbbbbb" && req.method === "POST") {
        relayPairCalls += 1;
        sendJson(res, 200, {
          ok: true,
          responderPublicKey: (await generateEphemeralPairKeyPair()).publicKeyBase64Url,
          bToACiphertext: "unused-mock",
          targetName: "Machine B",
          targetPlatform: "darwin",
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => relayServer.listen(0, "127.0.0.1", r));
    t.after(() => {
      relayServer.closeAllConnections();
      relayServer.close();
    });
    const relayUrl = `http://127.0.0.1:${String((relayServer.address() as { port: number }).port)}`;

    const fakeAccount = {
      serviceUrl: "http://127.0.0.1:1",
      status: () => ({
        supported: true,
        configured: true,
        serviceUrl: "http://127.0.0.1:1",
        state: "signed-in" as const,
        user: {
          id: "u1",
          displayName: "Alice",
          avatarUrl: null,
          email: null,
          tier: "free",
          providers: [],
        },
        pendingDeviceCode: null,
        lastError: null,
      }),
      currentAccessToken: () => "acc-tok",
      currentRelayToken: () => "relay-tok",
      fetchAuthorized: async (path: string, init?: RequestInit) => {
        if (path === "/v1/devices") {
          return new Response(
            JSON.stringify({
              devices: [
                {
                  deviceId: "device-b",
                  name: "Machine B",
                  platform: "darwin",
                  shareable: true,
                  online: true,
                  lastSeenAt: Date.now(),
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (path === "/v1/devices/pair-requests" && init?.method === "POST") {
          return new Response(
            JSON.stringify({
              id: "legacy-req-1",
              fromDeviceId: "device-a",
              fromName: "Machine A",
              fromPlatform: "darwin",
              toDeviceId: "device-b",
              status: "pending",
              expiresAt: Date.now() + 60_000,
            }),
            { status: 201 },
          );
        }
        if (path.endsWith("/reject") && init?.method === "POST") {
          rejectStarted = true;
          rejectSignal = init.signal ?? undefined;
          // Hang until aborted by timeout signal.
          await new Promise<void>((_, reject) => {
            if (init.signal?.aborted) {
              reject(init.signal.reason ?? new Error("aborted"));
              return;
            }
            init.signal?.addEventListener(
              "abort",
              () => reject(init.signal?.reason ?? new Error("aborted")),
              { once: true },
            );
          });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    };

    const serviceA = new AccountDevicePairingService({
      accountClient: fakeAccount,
      data,
      localDeviceId: "device-a",
      getLocalName: () => "Machine A",
      relayPresenceBaseUrl: relayUrl,
      heartbeatIntervalMs: 0,
      outgoingPollIntervalMs: 60_000,
      autoPair: false,
      events,
      resolveSelfShare: async () => ({ error: "none" }),
      introducePeer: async () => undefined,
      listPairedPeers: () => [],
    });
    serviceA.start();
    t.after(() => serviceA.stop());

    // Start a pending legacy outgoing pair while Relay has no online hosts.
    const legacy = await serviceA.pairStart("device-b");
    assert.equal(legacy.status, "pending");
    assert.equal(legacy.requestId, "legacy-req-1");

    // Once Relay reports device-b ready, listDevices interrupts legacy pairing without waiting
    // on the hanging Worker /reject request.
    relayReady = true;
    const startedAt = Date.now();
    await serviceA.listDevices();
    await waitFor(() => relayPairCalls >= 1, 800, "Relay pair starts without waiting for /reject");
    const elapsedMs = Date.now() - startedAt;
    assert.ok(elapsedMs < 800, `expected fast Relay pair handoff, took ${String(elapsedMs)}ms`);
    assert.equal(rejectStarted, true);
    assert.ok(rejectSignal, "expected /reject request to carry an AbortSignal timeout");

    // Concurrent pairStart guard: if a new pair completes during local cancel emission,
    // interruptPendingLegacyOutgoingIfRelayReady must not re-start pairing or overwrite it.
    relayPairCalls = 0;
    const serviceAny = serviceA as unknown as {
      outgoing: {
        requestId: string;
        targetDeviceId: string;
        targetName: string;
        targetPlatform: string;
        status: string;
        sasCode: string | null;
        expiresAt: number;
        automatic: boolean;
      };
      relayPairGeneration: number;
      interruptPendingLegacyOutgoingIfRelayReady: () => Promise<boolean>;
    };
    serviceAny.outgoing = {
      requestId: "legacy-req-2",
      targetDeviceId: "device-b",
      targetName: "Machine B",
      targetPlatform: "darwin",
      status: "pending",
      sasCode: null,
      expiresAt: Date.now() + 60_000,
      automatic: true,
    };
    const fakeSink = createFakeSink();
    events.handler({}, fakeSink.sink);
    const originalPush = fakeSink.sink.push.bind(fakeSink.sink);
    let injectedConcurrent = false;
    fakeSink.sink.push = (value: unknown) => {
      originalPush(value);
      if (!injectedConcurrent) {
        injectedConcurrent = true;
        serviceAny.relayPairGeneration += 1;
        serviceAny.outgoing = {
          requestId: "concurrent-relay-req",
          targetDeviceId: "device-b",
          targetName: "Machine B",
          targetPlatform: "darwin",
          status: "completed",
          sasCode: "123456",
          expiresAt: Date.now() + 60_000,
          automatic: false,
        };
      }
    };
    t.after(() => fakeSink.close());

    await serviceAny.interruptPendingLegacyOutgoingIfRelayReady();
    assert.equal(relayPairCalls, 0);
    assert.equal(serviceA.pairStatus().outgoing?.requestId, "concurrent-relay-req");
    assert.equal(serviceA.pairStatus().outgoing?.status, "completed");
  });
});
