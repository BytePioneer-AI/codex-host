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
});
