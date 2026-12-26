import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AccountClient } from "../src/account-client.ts";
import { AccountDevicePairingService } from "../src/account-device-pairing.ts";
import { ACCOUNT_SESSION_FILENAME } from "../src/account-store.ts";
import {
  buildDesktopSignalProfile,
  SignalAccountClient,
  type SignalWebSocketLike,
} from "../src/signal-account-client.ts";
import { DataDir } from "../src/store.ts";
import { createLocalSignalTestHarness } from "../../../services/account-worker/src/signal/local-signal-runtime.mjs";

function makeTempData(prefix = "codexhost-signal-desktop-"): {
  data: DataDir;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return {
    data: new DataDir(dir),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function extractCookie(setCookieHeader: string | null, name: string): string {
  for (const part of String(setCookieHeader ?? "").split(",")) {
    const m = new RegExp(`(?:^|\\s)${name}=([^;]+)`).exec(part);
    if (m?.[1]) return decodeURIComponent(m[1]);
  }
  throw new Error(`Cookie ${name} missing`);
}

async function createWorkerSession(
  harness: Awaited<ReturnType<typeof createLocalSignalTestHarness>>,
  clientName: string,
): Promise<{
  refreshToken: string;
  accessToken: string;
  user: { id: string; displayName: string; tier: string };
}> {
  const devRes = await harness.req("/auth/dev/login", {
    method: "POST",
    body: { email: "desktop@codexhost.local", displayName: "Desktop User", sub: "desktop-u1" },
  });
  assert.equal(devRes.status, 200);
  const cookie = `chost_session=${encodeURIComponent(extractCookie(devRes.headers.get("set-cookie"), "chost_session"))}`;

  const startRes = await harness.req("/v1/device/start", {
    method: "POST",
    body: { clientKind: "desktop", clientName },
  });
  const { deviceCode, userCode } = (await startRes.json()) as {
    deviceCode: string;
    userCode: string;
  };
  const pageRes = await harness.req(`/device?user_code=${encodeURIComponent(userCode)}`, {
    headers: { cookie },
  });
  const csrf = /name="csrf"\s+value="([^"]+)"/.exec(await pageRes.text())?.[1];
  assert.ok(csrf);
  const approveRes = await harness.req("/device/approve", {
    method: "POST",
    headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      user_code: userCode,
      csrf,
      action: "approve",
      lang: "en",
    }).toString(),
  });
  assert.equal(approveRes.status, 200);
  const pollRes = await harness.req("/v1/device/poll", {
    method: "POST",
    body: { deviceCode },
  });
  return (await pollRes.json()) as {
    refreshToken: string;
    accessToken: string;
    user: { id: string; displayName: string; tier: string };
  };
}

/** Bridge `SignalAccountClient`'s WebSocket interface directly onto the local UserSignalDO harness. */
function createHarnessWebSocketFactory(
  harness: Awaited<ReturnType<typeof createLocalSignalTestHarness>>,
): (url: string, headers: Record<string, string>) => SignalWebSocketLike {
  return (_url, headers) => {
    const emitter = new EventEmitter();
    let state = 0;
    let simWs:
      | {
          readyState: number;
          send: (data: string) => Promise<void>;
          close: (code?: number, reason?: string) => Promise<void>;
          drainMessages: () => string[];
          onMessage: (fn: (data: string) => void) => () => void;
          onClose: (fn: (info: { code: number; reason: string }) => void) => () => void;
        }
      | undefined;

    const auth = headers.authorization ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";

    void harness
      .connectSignalWs({ signalToken: token })
      .then((res) => {
        if (res.status !== 101 || !res.webSocket) {
          state = 3;
          emitter.emit("close", res.status === 401 ? 4401 : res.status === 403 ? 4403 : 4409, "");
          return;
        }
        simWs = res.webSocket;
        state = 1;
        const buffered = simWs.drainMessages();
        simWs.onMessage((data) => emitter.emit("message", data));
        simWs.onClose((info) => {
          state = 3;
          emitter.emit("close", info.code, info.reason);
        });
        emitter.emit("open");
        for (const msg of buffered) {
          emitter.emit("message", msg);
        }
      })
      .catch((err) => {
        state = 3;
        emitter.emit("error", err instanceof Error ? err : new Error(String(err)));
        emitter.emit("close", 1006, "connect_failed");
      });

    return {
      get readyState() {
        return simWs ? simWs.readyState : state;
      },
      send(data: string) {
        if (!simWs) throw new Error("Socket not open");
        void simWs.send(data);
      },
      close(code = 1000, reason = "") {
        state = 3;
        if (simWs) void simWs.close(code, reason);
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        emitter.on(event, listener);
      },
    } as SignalWebSocketLike;
  };
}

function createHarnessFetch(
  harness: Awaited<ReturnType<typeof createLocalSignalTestHarness>>,
): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const headers: Record<string, string> = {};
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => {
        headers[k] = v;
      });
    }
    return harness.req(`${parsed.pathname}${parsed.search}`, {
      method: init?.method ?? "GET",
      headers,
      body: typeof init?.body === "string" ? init.body : undefined,
    });
  }) as typeof fetch;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for signal condition");
}

describe("Desktop SignalAccountClient (Phase 2)", () => {
  it("builds accurate 3-axis profiles for official relay, self-hosted relay, Tailscale, LAN, and remote-access-off", () => {
    const official = buildDesktopSignalProfile({
      name: "Official Mac",
      platform: "darwin",
      appVersion: "0.62.0",
      share: {
        origin: "https://app.chost.dev",
        token: "secret-official",
        name: "Official Mac",
        relayV2: {
          relayUrl: "https://ws.chost.dev",
          hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
          trustDomain: "official",
        },
      },
    });
    assert.equal(official.remoteAccessEnabled, true);
    assert.equal(official.reachability, "global");
    assert.deepEqual(official.transportKinds, ["official_relay"]);
    assert.equal(official.relayHostId, "aaaaaaaaaaaaaaaaaaaaaaaaaa");
    assert.ok(official.shareFingerprint);

    const selfHosted = buildDesktopSignalProfile({
      name: "Corp Linux",
      platform: "linux",
      share: {
        origin: "https://relay.corp.internal",
        token: "secret-self",
        name: "Corp Linux",
        relayV2: {
          relayUrl: "https://relay.corp.internal",
          hostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
          trustDomain: "self-hosted",
        },
      },
    });
    assert.equal(selfHosted.remoteAccessEnabled, true);
    assert.equal(selfHosted.reachability, "global");
    assert.deepEqual(selfHosted.transportKinds, ["self_hosted_relay"]);

    const tailscale = buildDesktopSignalProfile({
      name: "TS Host",
      platform: "linux",
      share: {
        origin: "http://100.88.12.34:3210",
        token: "secret-ts",
        name: "TS Host",
      },
    });
    assert.equal(tailscale.remoteAccessEnabled, true);
    assert.equal(tailscale.reachability, "tailscale");
    assert.deepEqual(tailscale.transportKinds, ["tailscale"]);

    const lan = buildDesktopSignalProfile({
      name: "LAN Host",
      platform: "darwin",
      share: {
        origin: "http://192.168.1.42:3210",
        token: "secret-lan",
        name: "LAN Host",
      },
    });
    assert.equal(lan.remoteAccessEnabled, true);
    assert.equal(lan.reachability, "lan");
    assert.deepEqual(lan.transportKinds, ["lan"]);

    const disabled = buildDesktopSignalProfile({
      name: "Local Only",
      platform: "darwin",
      share: undefined,
    });
    assert.equal(disabled.remoteAccessEnabled, false);
    assert.equal(disabled.reachability, "none");
    assert.deepEqual(disabled.transportKinds, []);
    assert.equal(disabled.supportsSignalPair, false);
  });

  it("connects Official + Self-Hosted/Tailscale Desktops to UserSignalDO, runs bidirectional E2EE pairing without leaking self-hosted traffic, and syncs directory at low frequency", async () => {
    const harness = await createLocalSignalTestHarness();
    const tmpA = makeTempData("codexhost-sig-a-");
    const tmpB = makeTempData("codexhost-sig-b-");
    const fetchImpl = createHarnessFetch(harness);
    const baseCreateWs = createHarnessWebSocketFactory(harness);
    const openedSockets: SignalWebSocketLike[] = [];
    const createWs = (url: string, headers: Record<string, string>) => {
      const sock = baseCreateWs(url, headers);
      openedSockets.push(sock);
      return sock;
    };

    try {
      const sessA = await createWorkerSession(harness, "Official Mac");
      const sessB = await createWorkerSession(harness, "SelfHosted Linux");

      writeFileSync(
        tmpA.data.path(ACCOUNT_SESSION_FILENAME),
        JSON.stringify({ version: 1, refreshToken: sessA.refreshToken, user: sessA.user }),
        { mode: 0o600 },
      );
      writeFileSync(
        tmpB.data.path(ACCOUNT_SESSION_FILENAME),
        JSON.stringify({ version: 1, refreshToken: sessB.refreshToken, user: sessB.user }),
        { mode: 0o600 },
      );

      const accountA = new AccountClient({
        data: tmpA.data,
        serviceUrl: "https://account.chost.dev",
        fetchImpl,
        isRelayTokenNeeded: () => false,
        now: () => harness.getNow(),
      });
      const accountB = new AccountClient({
        data: tmpB.data,
        serviceUrl: "https://account.chost.dev",
        fetchImpl,
        isRelayTokenNeeded: () => false,
        now: () => harness.getNow(),
      });

      const introducedByA: Array<Record<string, unknown>> = [];
      const introducedByB: Array<Record<string, unknown>> = [];

      const shareA = {
        origin: "https://app.chost.dev",
        token: "secret-official-share-a",
        name: "Official Mac",
        relayV2: {
          relayUrl: "https://ws.chost.dev",
          hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
          trustDomain: "official" as const,
        },
      };
      const shareB = {
        origin: "http://100.90.1.5:3210",
        token: "secret-selfhost-share-b",
        name: "SelfHosted Linux",
        relayV2: {
          relayUrl: "https://relay.corp.internal",
          hostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
          trustDomain: "self-hosted" as const,
        },
      };

      const clientA = new SignalAccountClient({
        accountClient: accountA,
        localDeviceId: "dev-desktop-official",
        getProfile: () =>
          buildDesktopSignalProfile({ name: "Official Mac", platform: "darwin", share: shareA }),
        resolveSelfShare: async () => shareA,
        introducePeer: async (input) => {
          introducedByA.push(input as Record<string, unknown>);
        },
        autoPair: true,
        createWebSocket: createWs,
        fetchImpl,
        now: () => harness.getNow(),
      });
      const clientB = new SignalAccountClient({
        accountClient: accountB,
        localDeviceId: "dev-desktop-selfhost",
        getProfile: () =>
          buildDesktopSignalProfile({
            name: "SelfHosted Linux",
            platform: "linux",
            share: shareB,
          }),
        resolveSelfShare: async () => shareB,
        introducePeer: async (input) => {
          introducedByB.push(input as Record<string, unknown>);
        },
        autoPair: true,
        createWebSocket: createWs,
        fetchImpl,
        now: () => harness.getNow(),
      });

      try {
        clientA.start();
        clientB.start();
        await waitFor(() => clientA.isConnected && clientB.isConnected);

        const devices = await clientA.listDevices();
        assert.equal(devices.length, 2);
        const selfHostView = devices.find((d) => d.deviceId === "dev-desktop-selfhost");
        assert.ok(selfHostView);
        assert.equal(selfHostView.signalOnline, true);
        assert.equal(selfHostView.remoteAccessEnabled, true);
        assert.ok(selfHostView.transportKinds.includes("self_hosted_relay"));
        assert.ok(selfHostView.transportKinds.includes("tailscale"));

        // Unchanged profile does NOT write D1 directory again within 24h window.
        const writesBefore = harness.metrics.d1Writes;
        const skipped = await clientA.syncDirectoryIfNeeded("change");
        assert.equal(skipped, false);
        assert.equal(harness.metrics.d1Writes, writesBefore);

        // Bidirectional E2EE pairing over UserSignalDO: A pairs with self-hosted B.
        const pairResult = await clientA.pairDevice("dev-desktop-selfhost");
        assert.equal(pairResult.toDeviceId, "dev-desktop-selfhost");
        assert.match(pairResult.sasCode, /^\d{3}-\d{3}$/);

        await waitFor(() => introducedByA.length === 1 && introducedByB.length === 1);
        assert.equal(introducedByA[0]?.expectedNodeId, "dev-desktop-selfhost");
        assert.equal(
          (introducedByA[0]?.relayV2 as { trustDomain?: string; relayUrl?: string })?.trustDomain,
          "self-hosted",
          "self-hosted peer must retain trustDomain=self-hosted and never switch to official relay",
        );
        assert.equal(
          (introducedByA[0]?.relayV2 as { relayUrl?: string })?.relayUrl,
          "https://relay.corp.internal",
        );
        assert.equal(introducedByB[0]?.expectedNodeId, "dev-desktop-official");
        assert.equal(clientA.hasActiveCryptoMaterial(), false);
        assert.equal(clientB.hasActiveCryptoMaterial(), false);
      } finally {
        clientA.stop();
        clientB.stop();
        accountA.close();
        accountB.close();
      }
    } finally {
      tmpA.cleanup();
      tmpB.cleanup();
      harness.close();
    }
  });

  it("AccountDevicePairingService with enableSignalChannel shows self-hosted desktop online past 2.5m D1 threshold and pairs via pairStart", async () => {
    const harness = await createLocalSignalTestHarness();
    const tmpA = makeTempData("codexhost-svc-a-");
    const tmpB = makeTempData("codexhost-svc-b-");
    const fetchImpl = createHarnessFetch(harness);
    const baseCreateWs = createHarnessWebSocketFactory(harness);
    const openedSockets: SignalWebSocketLike[] = [];
    const createWs = (url: string, headers: Record<string, string>) => {
      const sock = baseCreateWs(url, headers);
      openedSockets.push(sock);
      return sock;
    };

    try {
      const sessA = await createWorkerSession(harness, "Mac Studio");
      const sessB = await createWorkerSession(harness, "SelfHosted MacBook");
      writeFileSync(
        tmpA.data.path(ACCOUNT_SESSION_FILENAME),
        JSON.stringify({ version: 1, refreshToken: sessA.refreshToken, user: sessA.user }),
        { mode: 0o600 },
      );
      writeFileSync(
        tmpB.data.path(ACCOUNT_SESSION_FILENAME),
        JSON.stringify({ version: 1, refreshToken: sessB.refreshToken, user: sessB.user }),
        { mode: 0o600 },
      );

      const accountA = new AccountClient({
        data: tmpA.data,
        serviceUrl: "https://account.chost.dev",
        fetchImpl,
        isRelayTokenNeeded: () => false,
        now: () => harness.getNow(),
      });
      const accountB = new AccountClient({
        data: tmpB.data,
        serviceUrl: "https://account.chost.dev",
        fetchImpl,
        isRelayTokenNeeded: () => false,
        now: () => harness.getNow(),
      });

      const pairedOnA: Array<{
        peerId: string;
        nodeId: string;
        relayV2?: Record<string, unknown>;
      }> = [];
      const pairedOnB: Array<{
        peerId: string;
        nodeId: string;
        relayV2?: Record<string, unknown>;
      }> = [];

      const shareA = {
        origin: "https://relay-a.corp.internal",
        token: "tok-a",
        name: "Mac Studio",
        relayV2: {
          relayUrl: "https://relay-a.corp.internal",
          hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
          trustDomain: "self-hosted" as const,
        },
      };
      const shareB = {
        origin: "https://relay-b.corp.internal",
        token: "tok-b",
        name: "SelfHosted MacBook",
        relayV2: {
          relayUrl: "https://relay-b.corp.internal",
          hostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
          trustDomain: "self-hosted" as const,
        },
      };

      const serviceA = new AccountDevicePairingService({
        accountClient: accountA,
        localDeviceId: "dev-svc-a",
        getLocalName: () => "Mac Studio",
        platform: "darwin",
        appVersion: "0.62.0",
        resolveSelfShare: async () => shareA,
        introducePeer: async (input) => {
          pairedOnA.push({
            peerId: `peer-${input.expectedNodeId}`,
            nodeId: input.expectedNodeId ?? "",
            ...(input.relayV2 ? { relayV2: input.relayV2 as Record<string, unknown> } : {}),
          });
        },
        listPairedPeers: () => pairedOnA.map((p) => ({ peerId: p.peerId, nodeId: p.nodeId })),
        heartbeatIntervalMs: 0,
        autoPair: false,
        enableSignalChannel: true,
        createSignalWebSocket: createWs,
        fetchImpl,
        now: () => harness.getNow(),
      });
      const serviceB = new AccountDevicePairingService({
        accountClient: accountB,
        localDeviceId: "dev-svc-b",
        getLocalName: () => "SelfHosted MacBook",
        platform: "darwin",
        appVersion: "0.62.0",
        resolveSelfShare: async () => shareB,
        introducePeer: async (input) => {
          pairedOnB.push({
            peerId: `peer-${input.expectedNodeId}`,
            nodeId: input.expectedNodeId ?? "",
            ...(input.relayV2 ? { relayV2: input.relayV2 as Record<string, unknown> } : {}),
          });
        },
        listPairedPeers: () => pairedOnB.map((p) => ({ peerId: p.peerId, nodeId: p.nodeId })),
        heartbeatIntervalMs: 0,
        autoPair: true,
        enableSignalChannel: true,
        createSignalWebSocket: createWs,
        fetchImpl,
        now: () => harness.getNow(),
      });

      try {
        serviceA.start();
        serviceB.start();
        await waitFor(
          () => openedSockets.length === 2 && openedSockets.every((s) => s.readyState === 1),
        );
        await new Promise((r) => setTimeout(r, 80));

        // Advance time by 5 minutes (well beyond legacy 2.5m D1 offline threshold),
        // simulating 60s keepalive pings so DO knows both sockets are live.
        for (let step = 0; step < 5; step += 1) {
          harness.advanceTime(60_000);
          for (const sock of openedSockets) {
            sock.send("ping");
          }
          await new Promise((r) => setTimeout(r, 15));
        }

        // Real Desktop RPC entry point: listDevices() MUST show self-hosted B as online!
        const listed = await serviceA.listDevices();
        const foundB = listed.devices.find((d) => d.deviceId === "dev-svc-b");
        assert.ok(
          foundB,
          "self-hosted desktop B must appear in AccountDevicePairingService.listDevices()",
        );
        assert.equal(
          foundB.online,
          true,
          "self-hosted desktop B must be online via DO signal channel",
        );
        assert.equal(foundB.shareable, true);
        assert.equal(foundB.reachability, "global");

        // Real Desktop RPC entry point: pairStart() pairs over DO signal channel without official relay!
        const pairView = await serviceA.pairStart("dev-svc-b");
        assert.equal(pairView.status, "completed");
        assert.equal(pairView.targetDeviceId, "dev-svc-b");
        assert.equal(pairView.bidirectional, true);
        await waitFor(() => pairedOnA.length === 1 && pairedOnB.length === 1);
        assert.equal(pairedOnA[0]?.nodeId, "dev-svc-b");
        assert.equal(pairedOnA[0]?.relayV2?.trustDomain, "self-hosted");
        assert.equal(pairedOnA[0]?.relayV2?.relayUrl, "https://relay-b.corp.internal");
        assert.equal(pairedOnB[0]?.nodeId, "dev-svc-a");
      } finally {
        serviceA.stop();
        serviceB.stop();
        accountA.close();
        accountB.close();
      }
    } finally {
      tmpA.cleanup();
      tmpB.cleanup();
      harness.close();
    }
  });

  it("AccountDevicePairingService with autoPair=false rejects incoming signal pairing without returning encrypted credentials", async () => {
    const harness = await createLocalSignalTestHarness();
    const tmpA = makeTempData("codexhost-noauto-a-");
    const tmpB = makeTempData("codexhost-noauto-b-");
    const fetchImpl = createHarnessFetch(harness);
    const baseCreateWs = createHarnessWebSocketFactory(harness);
    const openedSockets: SignalWebSocketLike[] = [];
    const createWs = (url: string, headers: Record<string, string>) => {
      const sock = baseCreateWs(url, headers);
      openedSockets.push(sock);
      return sock;
    };

    try {
      const sessA = await createWorkerSession(harness, "Initiator");
      const sessB = await createWorkerSession(harness, "Locked Responder");
      writeFileSync(
        tmpA.data.path(ACCOUNT_SESSION_FILENAME),
        JSON.stringify({ version: 1, refreshToken: sessA.refreshToken, user: sessA.user }),
        { mode: 0o600 },
      );
      writeFileSync(
        tmpB.data.path(ACCOUNT_SESSION_FILENAME),
        JSON.stringify({ version: 1, refreshToken: sessB.refreshToken, user: sessB.user }),
        { mode: 0o600 },
      );

      const accountA = new AccountClient({
        data: tmpA.data,
        serviceUrl: "https://account.chost.dev",
        fetchImpl,
        isRelayTokenNeeded: () => false,
        now: () => harness.getNow(),
      });
      const accountB = new AccountClient({
        data: tmpB.data,
        serviceUrl: "https://account.chost.dev",
        fetchImpl,
        isRelayTokenNeeded: () => false,
        now: () => harness.getNow(),
      });

      const introducedOnA: unknown[] = [];
      const introducedOnB: unknown[] = [];
      const share = {
        origin: "https://relay.corp.internal",
        token: "top-secret-token",
        name: "Locked Responder",
        relayV2: {
          relayUrl: "https://relay.corp.internal",
          hostId: "cccccccccccccccccccccccccc",
          trustDomain: "self-hosted" as const,
        },
      };

      const serviceA = new AccountDevicePairingService({
        accountClient: accountA,
        localDeviceId: "dev-noauto-a",
        getLocalName: () => "Initiator",
        platform: "darwin",
        resolveSelfShare: async () => share,
        introducePeer: async (input) => {
          introducedOnA.push(input);
        },
        listPairedPeers: () => [],
        heartbeatIntervalMs: 0,
        autoPair: true,
        enableSignalChannel: true,
        createSignalWebSocket: createWs,
        fetchImpl,
        now: () => harness.getNow(),
      });
      const serviceB = new AccountDevicePairingService({
        accountClient: accountB,
        localDeviceId: "dev-noauto-b",
        getLocalName: () => "Locked Responder",
        platform: "darwin",
        resolveSelfShare: async () => share,
        introducePeer: async (input) => {
          introducedOnB.push(input);
        },
        listPairedPeers: () => [],
        heartbeatIntervalMs: 0,
        autoPair: false,
        enableSignalChannel: true,
        createSignalWebSocket: createWs,
        fetchImpl,
        now: () => harness.getNow(),
      });

      try {
        serviceA.start();
        serviceB.start();
        await waitFor(
          () => openedSockets.length === 2 && openedSockets.every((s) => s.readyState === 1),
        );
        await new Promise((r) => setTimeout(r, 80));

        await assert.rejects(
          () => serviceA.pairStart("dev-noauto-b"),
          (err: unknown) =>
            err instanceof Error &&
            (err as { code?: string; details?: { code?: string } }).code ===
              "account/pair-start-failed" &&
            (err as { details?: { code?: string } }).details?.code === "rejected",
        );
        assert.equal(introducedOnA.length, 0, "initiator must not receive peer credentials");
        assert.equal(
          introducedOnB.length,
          0,
          "responder must not introduce peer when autoPair=false",
        );
      } finally {
        serviceA.stop();
        serviceB.stop();
        accountA.close();
        accountB.close();
      }
    } finally {
      tmpA.cleanup();
      tmpB.cleanup();
      harness.close();
    }
  });

  it("retries transient minute-55 auth_refresh failures and forces reconnect when outage outlasts signalToken expiry", async () => {
    const harness = await createLocalSignalTestHarness();
    const tmp = makeTempData("codexhost-authretry-");
    const baseFetch = createHarnessFetch(harness);
    const createWs = createHarnessWebSocketFactory(harness);

    try {
      const sess = await createWorkerSession(harness, "Retry Mac");
      writeFileSync(
        tmp.data.path(ACCOUNT_SESSION_FILENAME),
        JSON.stringify({ version: 1, refreshToken: sess.refreshToken, user: sess.user }),
        { mode: 0o600 },
      );

      let mintAttempts = 0;
      let failMintsRemaining = 0;
      const account = new AccountClient({
        data: tmp.data,
        serviceUrl: "https://account.chost.dev",
        fetchImpl: baseFetch,
        isRelayTokenNeeded: () => false,
        now: () => harness.getNow(),
      });

      const realMint = account.mintSignalToken.bind(account);
      let shortExpiryOverrideMs: number | undefined;
      const fakeAccount = {
        status: () => account.status(),
        mintSignalToken: async (
          deviceId: string,
          opts?: { clientRole?: "host" | "client"; forceRefresh?: boolean },
        ) => {
          mintAttempts += 1;
          if (failMintsRemaining > 0) {
            failMintsRemaining -= 1;
            throw new Error("Simulated minute-55 transient network failure");
          }
          const minted = await realMint(deviceId, opts);
          if (shortExpiryOverrideMs !== undefined) {
            return {
              ...minted,
              issuedAtMs: harness.getNow(),
              expiresAtMs: harness.getNow() + shortExpiryOverrideMs,
              receivedAtMs: harness.getNow(),
            };
          }
          return minted;
        },
      };

      // Part A: transient failure at renewal window retries with backoff and heals in-place before expiry!
      shortExpiryOverrideMs = 400;
      const client = new SignalAccountClient({
        accountClient: fakeAccount,
        localDeviceId: "dev-auth-retry",
        getProfile: () =>
          buildDesktopSignalProfile({ name: "Retry Mac", platform: "darwin", share: undefined }),
        resolveSelfShare: async () => undefined,
        introducePeer: async () => undefined,
        autoPair: false,
        createWebSocket: createWs,
        fetchImpl: baseFetch,
        now: () => harness.getNow(),
        authRefreshLeadMs: 250,
        minAuthRefreshDelayMs: 30,
        authRefreshRetryBaseMs: 30,
        authRefreshRetryMaxMs: 60,
        authRefreshAckTimeoutMs: 120,
        reconnectBaseMs: 30,
        reconnectMaxMs: 60,
      });

      try {
        client.start();
        await waitFor(() => client.isConnected);
        const initialEpoch = client.currentConnEpoch;
        const initialExp = client.activeTokenExpiresAtMs ?? 0;

        // Fail the next 2 auth_refresh attempts transiently, then succeed on the 3rd!
        failMintsRemaining = 2;
        shortExpiryOverrideMs = 600;
        await waitFor(() => (client.activeTokenExpiresAtMs ?? 0) > initialExp, 2_000);
        assert.equal(
          client.currentConnEpoch,
          initialEpoch,
          "transient failure before expiry must recover in-place via auth_refresh without disconnecting",
        );
        assert.ok(
          mintAttempts >= 4,
          "must have retried failed auth_refresh attempts automatically",
        );

        // Part B: prolonged outage past token expiry (simulating minute 55 -> minute 67 outage).
        // Client must NOT keep a zombie socket open with expired token; it must close (4001) and
        // reconnect automatically once network recovers!
        const expBeforeOutage = client.activeTokenExpiresAtMs ?? 0;
        failMintsRemaining = 100;
        // Advance virtual clock past expiry so remainingMs <= 0 on next renewal tick.
        harness.advanceTime(1_000);
        await waitFor(() => !client.isConnected, 2_000);
        assert.equal(
          client.isConnected,
          false,
          "expired socket must be closed instead of staying zombie",
        );

        // Network recovers (minute 67): allow minting again and verify automatic reconnect!
        failMintsRemaining = 0;
        shortExpiryOverrideMs = 60_000;
        await waitFor(
          () => client.isConnected && (client.activeTokenExpiresAtMs ?? 0) > expBeforeOutage,
          2_500,
        );
        assert.ok(
          client.currentConnEpoch > initialEpoch,
          "reconnected socket after expiry must establish a fresh connEpoch with fresh token",
        );
      } finally {
        client.stop();
        account.close();
      }
    } finally {
      tmp.cleanup();
      harness.close();
    }
  });

  it("honors Retry-After on 429/503 across connect + directory sync for full 15m window and recovers after server re-enables", async (t) => {
    const harness = await createLocalSignalTestHarness();
    const tmp = makeTempData("codexhost-rollback-");
    const baseFetch = createHarnessFetch(harness);

    const flushAsync = async (rounds = 8) => {
      for (let i = 0; i < rounds; i += 1) {
        await new Promise<void>((r) => setImmediate(r));
      }
    };

    try {
      const sess = await createWorkerSession(harness, "Rollback Mac");
      writeFileSync(
        tmp.data.path(ACCOUNT_SESSION_FILENAME),
        JSON.stringify({ version: 1, refreshToken: sess.refreshToken, user: sess.user }),
        { mode: 0o600 },
      );

      let tokenCalls = 0;
      let devicesCalls = 0;
      let directoryCalls = 0;
      let lastDirectoryBodyName = "";
      let currentName = "Rollback Mac";
      const wrappedFetch: typeof fetch = (async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/v1/signal/token")) {
          tokenCalls += 1;
        } else if (url.endsWith("/v1/signal/devices")) {
          devicesCalls += 1;
        } else if (url.endsWith("/v1/signal/directory")) {
          directoryCalls += 1;
          if (typeof init?.body === "string") {
            try {
              const parsed = JSON.parse(init.body) as { name?: unknown };
              if (typeof parsed.name === "string") lastDirectoryBodyName = parsed.name;
            } catch {
              // ignore
            }
          }
        }
        return baseFetch(input, init);
      }) as typeof fetch;

      t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

      const account = new AccountClient({
        data: tmp.data,
        serviceUrl: "https://account.chost.dev",
        fetchImpl: wrappedFetch,
        isRelayTokenNeeded: () => false,
        now: () => harness.getNow(),
      });

      // Flip server-side kill-switch: /v1/signal/token returns 503 signal_disabled + Retry-After: 900 (15m).
      harness.env.SIGNAL_ENABLED = "false";
      await assert.rejects(
        () => account.mintSignalToken("dev-rb", { clientRole: "host" }),
        (err: unknown) => {
          const details = (
            err as { details?: { status?: number; error?: string; retryAfterMs?: number } }
          )?.details;
          return (
            details?.status === 503 &&
            details?.error === "signal_disabled" &&
            details?.retryAfterMs === 900_000
          );
        },
      );
      assert.equal(tokenCalls, 1, "initial mint attempt made 1 HTTP call");

      // Start SignalAccountClient (triggers BOTH connectOnce AND syncDirectoryIfNeeded) while
      // server-side Retry-After: 900 (15 min) is active, then simulate 14 full minutes!
      const client = new SignalAccountClient({
        accountClient: account,
        localDeviceId: "dev-rb",
        getProfile: () =>
          buildDesktopSignalProfile({ name: currentName, platform: "darwin", share: undefined }),
        resolveSelfShare: async () => undefined,
        introducePeer: async () => undefined,
        createWebSocket: createHarnessWebSocketFactory(harness),
        fetchImpl: wrappedFetch,
        now: () => harness.getNow(),
      });

      try {
        client.start();
        await flushAsync();

        // Advance minute-by-minute across 14 full minutes (well past the 6-minute window where
        // directory retry previously fired 5 extra requests!), AND simulate repeated manual
        // pull-to-refresh `listDevices()` calls during the cooldown: ZERO extra HTTP calls!
        for (let m = 0; m < 14; m += 1) {
          harness.advanceTime(60_000);
          t.mock.timers.tick(60_000);
          await flushAsync(6);
          if (m % 3 === 0) {
            await client.listDevices().catch(() => null);
          }
        }
        assert.equal(client.isConnected, false);
        assert.equal(
          tokenCalls,
          1,
          "ZERO additional /v1/signal/token HTTP requests allowed during the entire 15-minute Retry-After window",
        );
        assert.equal(
          devicesCalls,
          0,
          "repeated manual listDevices() pull-to-refresh must make ZERO /v1/signal/devices requests during cooldown",
        );

        // Server re-enables signaling at minute 15 -> client recovers automatically after Retry-After expires!
        harness.env.SIGNAL_ENABLED = "true";
        harness.evictAllDoInstances();
        for (let m = 0; m < 3 && !client.isConnected; m += 1) {
          harness.advanceTime(60_000);
          t.mock.timers.tick(60_000);
          await flushAsync(10);
        }
        assert.equal(
          client.isConnected,
          true,
          "client must recover once Retry-After elapses and server re-enables",
        );
        assert.ok(tokenCalls >= 2);
        // Let any in-flight startup directory sync settle cleanly while signaling is enabled.
        await flushAsync(20);

        // Now simulate server rollback WHILE client holds a valid cached signalToken and over
        // 6 consecutive minutes the user repeatedly pulls to refresh (`listDevices()`) AND
        // device profile/state changes (`syncDirectoryIfNeeded("change")`):
        // first 503 sets 15m cooldown; all subsequent listDevices + directory syncs make ZERO HTTP requests!
        harness.env.SIGNAL_ENABLED = "false";
        harness.evictAllDoInstances();
        const devicesBeforeRollbackPull = devicesCalls;
        const directoryBeforeRollbackPull = directoryCalls;
        const tokensBeforeRollbackPull = tokenCalls;
        await assert.rejects(() => client.listDevices(), /HTTP 503/);
        assert.equal(devicesCalls, devicesBeforeRollbackPull + 1);
        for (let m = 1; m <= 6; m += 1) {
          harness.advanceTime(60_000);
          t.mock.timers.tick(60_000);
          await flushAsync(6);
          currentName = `Rollback Mac Renamed ${String(m)}`;
          await assert.rejects(() => client.listDevices(), /Retry-After/);
          const synced = await client.syncDirectoryIfNeeded("change");
          assert.equal(synced, false);
        }
        assert.equal(
          devicesCalls,
          devicesBeforeRollbackPull + 1,
          "manual listDevices() after 503 signal_disabled must NOT bypass 15m cooldown even with cached token",
        );
        assert.equal(
          directoryCalls,
          directoryBeforeRollbackPull,
          "device profile/state changes (syncDirectoryIfNeeded) must NOT bypass 15m cooldown even with cached token",
        );
        assert.equal(tokensBeforeRollbackPull, tokenCalls);

        // Once the 15-minute cooldown finishes and server re-enables, client flushes EXACTLY ONE
        // deferred directory sync carrying the latest renamed device state!
        harness.env.SIGNAL_ENABLED = "true";
        harness.evictAllDoInstances();
        for (let m = 7; m <= 16; m += 1) {
          harness.advanceTime(60_000);
          t.mock.timers.tick(60_000);
          await flushAsync(8);
        }
        assert.equal(
          directoryCalls,
          directoryBeforeRollbackPull + 1,
          "must send exactly ONE deferred directory update once cooldown elapses",
        );
        assert.equal(
          lastDirectoryBodyName,
          "Rollback Mac Renamed 6",
          "deferred directory update after cooldown must carry the latest device state",
        );

        // Non-blocking review edge case: rename then revert back to original name during cooldown
        // must re-arm the remaining 24h directory renewal timer instead of losing future renewals!
        harness.env.SIGNAL_ENABLED = "false";
        harness.evictAllDoInstances();
        await assert.rejects(() => client.listDevices(), /HTTP 503/);
        const dirsBeforeRevert = directoryCalls;
        currentName = "Temp Name During Cooldown";
        assert.equal(await client.syncDirectoryIfNeeded("change"), false);
        currentName = "Rollback Mac Renamed 6";
        assert.equal(await client.syncDirectoryIfNeeded("change"), false);

        // Cooldown ends at +16m: unchanged name skips immediate write but re-arms the remaining 24h timer.
        harness.env.SIGNAL_ENABLED = "true";
        harness.evictAllDoInstances();
        for (let m = 0; m < 16; m += 1) {
          harness.advanceTime(60_000);
          t.mock.timers.tick(60_000);
          await flushAsync(6);
        }
        assert.equal(
          directoryCalls,
          dirsBeforeRevert,
          "reverted identical name skips redundant directory write right after cooldown",
        );

        // Advance to 24h after last sync: re-armed 24h renewal MUST fire!
        for (let h = 0; h < 24; h += 1) {
          harness.advanceTime(60 * 60_000);
          t.mock.timers.tick(60 * 60_000);
          await flushAsync(6);
        }
        assert.equal(
          directoryCalls,
          dirsBeforeRevert + 1,
          "24h directory renewal timer must remain armed after rename-then-revert during cooldown",
        );
      } finally {
        client.stop();
        account.close();
        t.mock.timers.reset();
      }
    } finally {
      tmp.cleanup();
      harness.close();
    }
  });

  it("24-hour full-day cost benchmark: compares Self-Hosted and Official Relay v2 Desktops under 1h vs 12h signalToken TTL", async () => {
    interface BenchmarkRow {
      scenario: string;
      workerRequests: number;
      d1Reads: number;
      d1WriteStatements: number;
      estimatedD1BilledRows: number;
      d1DdlCalls: number;
      authRefreshCalls: number;
      relayTokenCalls: number;
      signalTokenCalls: number;
      directoryCalls: number;
      doWakeups: number;
      autoRespondedPings: number;
    }

    async function run24hScenario(opts: {
      scenario: string;
      officialRelay: boolean;
      signalTokenTtlSec: number;
      initialStaggerMin?: number;
    }): Promise<BenchmarkRow> {
      const harness = await createLocalSignalTestHarness({
        envOverrides: { SIGNAL_TOKEN_TTL_SEC: String(opts.signalTokenTtlSec) },
      });
      const tmp = makeTempData("codexhost-24h-");
      const baseFetch = createHarnessFetch(harness);

      const endpointCounts = {
        authRefresh: 0,
        relayToken: 0,
        signalToken: 0,
        directory: 0,
      };

      const countingFetch: typeof fetch = (async (input, init) => {
        const rawUrl =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const path = new URL(rawUrl).pathname;
        if (path === "/v1/auth/refresh") endpointCounts.authRefresh += 1;
        else if (path === "/v1/relay-token") endpointCounts.relayToken += 1;
        else if (path === "/v1/signal/token") endpointCounts.signalToken += 1;
        else if (path === "/v1/signal/directory") endpointCounts.directory += 1;
        return baseFetch(input, init);
      }) as typeof fetch;

      try {
        const sess = await createWorkerSession(harness, opts.scenario);
        writeFileSync(
          tmp.data.path(ACCOUNT_SESSION_FILENAME),
          JSON.stringify({ version: 1, refreshToken: sess.refreshToken, user: sess.user }),
          { mode: 0o600 },
        );

        const account = new AccountClient({
          data: tmp.data,
          serviceUrl: "https://account.chost.dev",
          fetchImpl: countingFetch,
          isRelayTokenNeeded: () => opts.officialRelay,
          now: () => harness.getNow(),
        });

        // Reset counters after login setup so we measure pure 24h steady-state runtime.
        harness.resetMetrics();
        endpointCounts.authRefresh = 0;
        endpointCounts.relayToken = 0;
        endpointCounts.signalToken = 0;
        endpointCounts.directory = 0;

        // Startup: hydrate relayToken (only if official) and mint signalToken + open DO WS + 1 directory upsert.
        const now0 = harness.getNow();
        let nextRelayRenewAt = Number.POSITIVE_INFINITY;
        if (opts.officialRelay) {
          await account.ensureValidRelayToken(true);
          // Official relay renews 5 min before 1h relayToken TTL (55m).
          nextRelayRenewAt = now0 + 55 * 60_000;
        }

        // Optional 25-minute stagger between Relay v2 startup and Signal WS connect.
        if (opts.initialStaggerMin) {
          harness.advanceTime(opts.initialStaggerMin * 60_000);
        }

        const initialSignal = await account.mintSignalToken("dev-bench-1", { clientRole: "host" });
        const wsConn = await harness.connectSignalWs({ signalToken: initialSignal.signalToken });
        assert.equal(wsConn.status, 101);
        const ws = wsConn.webSocket!;
        await ws.send(
          JSON.stringify({
            type: "register",
            profile: {
              name: opts.scenario,
              platform: "darwin",
              appVersion: "0.62.0",
              clientRole: "host",
              remoteAccessEnabled: true,
              reachability: "global",
              transportKinds: [opts.officialRelay ? "official_relay" : "self_hosted_relay"],
              supportsSignalPair: true,
            },
          }),
        );
        const dirRes = await countingFetch("https://account.chost.dev/v1/signal/directory", {
          method: "PUT",
          headers: {
            authorization: `Bearer ${initialSignal.signalToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            deviceId: "dev-bench-1",
            name: opts.scenario,
            platform: "darwin",
            clientRole: "host",
            remoteAccessEnabled: true,
            reachability: "global",
          }),
        });
        assert.equal(dirRes.status, 200);

        const signalLeadMs = 5 * 60_000;
        let nextSignalRenewAt = initialSignal.expiresAtMs - signalLeadMs;
        const endAt = now0 + 24 * 60 * 60 * 1000;

        // Step minute-by-minute across 24 virtual hours (with hibernation eviction between events!).
        while (harness.getNow() < endAt) {
          harness.advanceTime(60_000);
          const t = harness.getNow();

          // Simulate DO hibernating between events and responding to 60s "ping" -> "pong" with 0 wakeups.
          harness.evictAllDoInstances();
          await ws.send("ping");

          if (opts.officialRelay && t >= nextRelayRenewAt) {
            const refreshedRelay = await account.ensureValidRelayToken(true);
            assert.ok(refreshedRelay, "official relayToken renewal must succeed");
            nextRelayRenewAt = t + 55 * 60_000;
          }

          if (t >= nextSignalRenewAt) {
            const freshSig = await account.mintSignalToken("dev-bench-1", {
              clientRole: "host",
              forceRefresh: true,
            });
            await ws.send(
              JSON.stringify({ type: "auth_refresh", signalToken: freshSig.signalToken }),
            );
            nextSignalRenewAt = freshSig.expiresAtMs - signalLeadMs;
            // When AccountClient runs /v1/auth/refresh for signalToken, it also receives a fresh
            // 1h relayToken and reschedules Official Relay's timer to +55m (matching real AccountClient!).
            if (opts.officialRelay && account.currentRelayToken()) {
              nextRelayRenewAt = t + 55 * 60_000;
            }
          }
        }

        account.close();
        const d1WriteStatements = harness.metrics.d1Writes;
        const estimatedD1BilledRows =
          endpointCounts.authRefresh * 3 +
          endpointCounts.directory * 2 +
          Math.max(0, d1WriteStatements - endpointCounts.authRefresh - endpointCounts.directory);
        return {
          scenario: opts.scenario,
          workerRequests: harness.metrics.workerRequests,
          d1Reads: harness.metrics.d1Reads,
          d1WriteStatements,
          estimatedD1BilledRows,
          d1DdlCalls: harness.metrics.d1DdlCalls,
          authRefreshCalls: endpointCounts.authRefresh,
          relayTokenCalls: endpointCounts.relayToken,
          signalTokenCalls: endpointCounts.signalToken,
          directoryCalls: endpointCounts.directory,
          doWakeups: harness.metrics.doWakeups,
          autoRespondedPings: harness.metrics.autoRespondedPings,
        };
      } finally {
        tmp.cleanup();
        harness.close();
      }
    }

    const self1h = await run24hScenario({
      scenario: "self-hosted (1h default)",
      officialRelay: false,
      signalTokenTtlSec: 3600,
    });
    const self12h = await run24hScenario({
      scenario: "self-hosted (12h configured)",
      officialRelay: false,
      signalTokenTtlSec: 43200,
    });
    const official1h = await run24hScenario({
      scenario: "official relay (1h default, 25m stagger)",
      officialRelay: true,
      signalTokenTtlSec: 3600,
      initialStaggerMin: 25,
    });
    const official12h = await run24hScenario({
      scenario: "official relay (12h configured, 25m stagger)",
      officialRelay: true,
      signalTokenTtlSec: 43200,
      initialStaggerMin: 25,
    });

    for (const row of [self1h, self12h, official1h, official12h]) {
      assert.equal(row.d1DdlCalls, 0, `${row.scenario}: zero runtime D1 DDL calls across 24h`);
      assert.ok(row.autoRespondedPings >= 1400, `${row.scenario}: 60s auto-ping ran all day`);
    }

    // Self-hosted 12h cuts auth refreshes & D1 writes dramatically vs 1h default.
    assert.ok(
      self12h.authRefreshCalls <= 4 && self1h.authRefreshCalls >= 24,
      `expected 12h self-hosted refreshes (${self12h.authRefreshCalls}) << 1h (${self1h.authRefreshCalls})`,
    );
    assert.ok(
      self12h.d1WriteStatements < self1h.d1WriteStatements * 0.25,
      `expected 12h self-hosted D1 write statements (${self12h.d1WriteStatements}) < 25% of 1h (${self1h.d1WriteStatements})`,
    );
    assert.ok(
      self12h.estimatedD1BilledRows < self1h.estimatedD1BilledRows * 0.25,
      `expected 12h self-hosted estimated D1 billed rows (${self12h.estimatedD1BilledRows}) < 25% of 1h (${self1h.estimatedD1BilledRows})`,
    );

    // Official relay with 25-minute stagger must NOT double-refresh (~27/day, NOT ~52/day).
    assert.ok(
      official1h.authRefreshCalls <= 32,
      `official 1h staggered refreshes must stay ~27/day, got ${official1h.authRefreshCalls}`,
    );
    assert.ok(
      official12h.authRefreshCalls <= 30,
      `official 12h staggered refreshes must stay ~27/day, got ${official12h.authRefreshCalls}`,
    );
    assert.ok(
      official12h.signalTokenCalls <= 4 && official1h.signalTokenCalls >= 24,
      `expected 12h official signalToken calls (${official12h.signalTokenCalls}) << 1h (${official1h.signalTokenCalls})`,
    );

    console.log(
      "\n=== 24h Full-Day Benchmark (1 Desktop) ===\n" +
        JSON.stringify([self1h, self12h, official1h, official12h], null, 2),
    );
  });

  it("recovers when real /v1/auth/refresh returns HTTP 503 at minute 55 (does NOT misclassify as account revocation)", async (t) => {
    const harness = await createLocalSignalTestHarness();
    const tmp = makeTempData("codexhost-refresh-503-");
    const baseFetch = createHarnessFetch(harness);
    const createWs = createHarnessWebSocketFactory(harness);

    const flushMicrotasks = async (rounds = 8) => {
      for (let i = 0; i < rounds; i += 1) {
        await new Promise<void>((r) => setImmediate(r));
      }
    };

    try {
      const sess = await createWorkerSession(harness, "Real 503 Recovery Mac");
      writeFileSync(
        tmp.data.path(ACCOUNT_SESSION_FILENAME),
        JSON.stringify({ version: 1, refreshToken: sess.refreshToken, user: sess.user }),
        { mode: 0o600 },
      );

      let refresh503Active = false;
      let refresh503Count = 0;
      let refresh200Count = 0;
      const wrappedFetch: typeof fetch = (async (input, init) => {
        const rawUrl =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const path = new URL(rawUrl).pathname;
        if (path === "/v1/auth/refresh") {
          if (refresh503Active) {
            refresh503Count += 1;
            return new Response(
              JSON.stringify({ ok: false, error: "service_temporarily_unavailable" }),
              { status: 503, headers: { "content-type": "application/json" } },
            );
          }
          const res = await baseFetch(input, init);
          if (res.status === 200) refresh200Count += 1;
          return res;
        }
        return baseFetch(input, init);
      }) as typeof fetch;

      // Enable deterministic fake setTimeout/setInterval so we can test the exact real 1h TTL
      // production timeline: minute 55 (503 outage) -> minute 60 (expiry) -> minute 67 (recovery).
      t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });

      // Real AccountClient (NO mocked mintSignalToken!) + real SignalAccountClient with 1h default TTL.
      const account = new AccountClient({
        data: tmp.data,
        serviceUrl: "https://account.chost.dev",
        fetchImpl: wrappedFetch,
        isRelayTokenNeeded: () => false,
        now: () => harness.getNow(),
      });

      const client = new SignalAccountClient({
        accountClient: account,
        localDeviceId: "dev-real-503",
        getProfile: () =>
          buildDesktopSignalProfile({
            name: "Real 503 Recovery Mac",
            platform: "darwin",
            share: undefined,
          }),
        resolveSelfShare: async () => undefined,
        introducePeer: async () => undefined,
        createWebSocket: createWs,
        fetchImpl: wrappedFetch,
        now: () => harness.getNow(),
      });

      try {
        client.start();
        for (let i = 0; i < 10 && !client.isConnected; i += 1) {
          t.mock.timers.tick(5);
          await flushMicrotasks();
        }
        assert.equal(client.isConnected, true, "client must connect initially");
        const initialEpoch = client.currentConnEpoch;
        const initialExp = client.activeTokenExpiresAtMs ?? 0;
        const refresh200Before = refresh200Count;

        // Advance minute-by-minute to minute 54 (keepalive pings keep WS healthy),
        // then trigger real /v1/auth/refresh 503 at minute 55!
        for (let m = 0; m < 54; m += 1) {
          harness.advanceTime(60_000);
          t.mock.timers.tick(60_000);
          await flushMicrotasks(4);
        }
        assert.equal(client.isConnected, true, "client stays healthy up to minute 54");

        // Minute 55: inject real HTTP 503 on POST /v1/auth/refresh.
        refresh503Active = true;
        harness.advanceTime(60_000);
        t.mock.timers.tick(60_000);
        await flushMicrotasks(12);
        assert.ok(
          refresh503Count >= 1,
          "minute-55 renewal must hit real POST /v1/auth/refresh -> 503",
        );
        assert.equal(
          account.status().state,
          "signed-in",
          "transient 503 on /v1/auth/refresh must NOT sign out AccountClient",
        );

        // Continue outage through minute 61 (past 60m signalToken expiry):
        // client retries before expiry, then closes expired WS (4001) instead of staying zombie
        // and does NOT mark fatalAuthStopped!
        for (let m = 0; m < 6; m += 1) {
          harness.advanceTime(60_000);
          t.mock.timers.tick(60_000);
          await flushMicrotasks(12);
        }
        assert.ok(refresh503Count >= 3, "must retry multiple times with backoff during outage");
        assert.equal(
          client.isConnected,
          false,
          "expired WS must be closed past minute 60 instead of staying zombie",
        );
        assert.equal(
          account.status().state,
          "signed-in",
          "session remains signed-in across outage",
        );

        // Minute 62..67: network recovers (real /v1/auth/refresh returns 200 again).
        refresh503Active = false;
        for (let m = 0; m < 6 && !client.isConnected; m += 1) {
          harness.advanceTime(60_000);
          t.mock.timers.tick(60_000);
          await flushMicrotasks(12);
        }
        assert.equal(
          client.isConnected,
          true,
          "client must automatically reconnect by minute 67 once /v1/auth/refresh recovers from 503",
        );
        assert.ok(refresh200Count > refresh200Before, "must complete real /v1/auth/refresh -> 200");
        assert.ok(
          client.currentConnEpoch > initialEpoch,
          "reconnected socket must establish a fresh connEpoch",
        );
        assert.ok(
          (client.activeTokenExpiresAtMs ?? 0) > initialExp,
          "reconnected socket must hold a newly minted signalToken",
        );
      } finally {
        client.stop();
        account.close();
        t.mock.timers.reset();
      }
    } finally {
      tmp.cleanup();
      harness.close();
    }
  });

  it("AccountDevicePairingService immediately marks disconnected self-hosted desktop offline within 2.5m window while preserving legacy device online status", async () => {
    const harness = await createLocalSignalTestHarness();
    const tmpA = makeTempData("codexhost-off-a-");
    const tmpB = makeTempData("codexhost-off-b-");
    const fetchImpl = createHarnessFetch(harness);
    const baseCreateWs = createHarnessWebSocketFactory(harness);
    const openedSockets: SignalWebSocketLike[] = [];
    const createWs = (url: string, headers: Record<string, string>) => {
      const sock = baseCreateWs(url, headers);
      openedSockets.push(sock);
      return sock;
    };

    try {
      const sessA = await createWorkerSession(harness, "Mac A");
      const sessB = await createWorkerSession(harness, "SelfHosted B");
      const sessLegacy = await createWorkerSession(harness, "Legacy Host C");

      writeFileSync(
        tmpA.data.path(ACCOUNT_SESSION_FILENAME),
        JSON.stringify({ version: 1, refreshToken: sessA.refreshToken, user: sessA.user }),
        { mode: 0o600 },
      );
      writeFileSync(
        tmpB.data.path(ACCOUNT_SESSION_FILENAME),
        JSON.stringify({ version: 1, refreshToken: sessB.refreshToken, user: sessB.user }),
        { mode: 0o600 },
      );

      // Register a legacy-only desktop via old heartbeat endpoint (never connects to DO signal).
      const legacyHb = await harness.req("/v1/devices/heartbeat?dir=1", {
        method: "PUT",
        headers: { authorization: `Bearer ${sessLegacy.accessToken}` },
        body: {
          deviceId: "dev-legacy-c",
          name: "Legacy Host C",
          platform: "darwin",
          appVersion: "0.60.0",
          shareable: true,
          reachability: "global",
        },
      });
      assert.equal(legacyHb.status, 200);

      const accountA = new AccountClient({
        data: tmpA.data,
        serviceUrl: "https://account.chost.dev",
        fetchImpl,
        isRelayTokenNeeded: () => false,
        now: () => harness.getNow(),
      });
      const accountB = new AccountClient({
        data: tmpB.data,
        serviceUrl: "https://account.chost.dev",
        fetchImpl,
        isRelayTokenNeeded: () => false,
        now: () => harness.getNow(),
      });

      const shareB = {
        origin: "https://relay-b.corp.internal",
        token: "tok-b",
        name: "SelfHosted B",
        relayV2: {
          relayUrl: "https://relay-b.corp.internal",
          hostId: "bbbbbbbbbbbbbbbbbbbbbbbbbb",
          trustDomain: "self-hosted" as const,
        },
      };

      const serviceA = new AccountDevicePairingService({
        accountClient: accountA,
        localDeviceId: "dev-off-a",
        getLocalName: () => "Mac A",
        platform: "darwin",
        resolveSelfShare: async () => ({ error: "disabled" }),
        introducePeer: async () => undefined,
        listPairedPeers: () => [],
        heartbeatIntervalMs: 0,
        autoPair: false,
        enableSignalChannel: true,
        createSignalWebSocket: createWs,
        fetchImpl,
        now: () => harness.getNow(),
      });
      const serviceB = new AccountDevicePairingService({
        accountClient: accountB,
        localDeviceId: "dev-off-b",
        getLocalName: () => "SelfHosted B",
        platform: "darwin",
        resolveSelfShare: async () => shareB,
        introducePeer: async () => undefined,
        listPairedPeers: () => [],
        heartbeatIntervalMs: 0,
        autoPair: false,
        enableSignalChannel: true,
        createSignalWebSocket: createWs,
        fetchImpl,
        now: () => harness.getNow(),
      });

      try {
        serviceA.start();
        serviceB.start();
        await waitFor(
          () => openedSockets.length === 2 && openedSockets.every((s) => s.readyState === 1),
        );
        await new Promise((r) => setTimeout(r, 80));

        // While connected (T+10s): BOTH signal-managed B and legacy C show online.
        harness.advanceTime(10_000);
        const beforeDisconnect = await serviceA.listDevices();
        assert.equal(
          beforeDisconnect.devices.find((d) => d.deviceId === "dev-off-b")?.online,
          true,
          "connected self-hosted desktop B must be online",
        );
        assert.equal(
          beforeDisconnect.devices.find((d) => d.deviceId === "dev-legacy-c")?.online,
          true,
          "legacy desktop C within 2.5m window must be online",
        );

        // Disconnect self-hosted desktop B at T+30s (well INSIDE legacy 2.5m D1 online window!).
        harness.advanceTime(20_000);
        serviceB.stop();
        await new Promise((r) => setTimeout(r, 40));

        // Immediately at T+35s (NOT waiting 2.5 minutes!):
        // Signal-managed B MUST be offline immediately; legacy C MUST remain online!
        harness.advanceTime(5_000);
        const afterDisconnect = await serviceA.listDevices();
        assert.equal(
          afterDisconnect.devices.find((d) => d.deviceId === "dev-off-b")?.online,
          false,
          "disconnected self-hosted desktop B must immediately show offline (not wait 2.5m)",
        );
        assert.equal(
          afterDisconnect.devices.find((d) => d.deviceId === "dev-legacy-c")?.online,
          true,
          "legacy non-signal desktop C must retain legacy online compatibility",
        );
      } finally {
        serviceA.stop();
        serviceB.stop();
        accountA.close();
        accountB.close();
      }
    } finally {
      tmpA.cleanup();
      tmpB.cleanup();
      harness.close();
    }
  });
});
