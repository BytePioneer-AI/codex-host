import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AccountClient } from "../src/account-client.ts";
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
    const createWs = createHarnessWebSocketFactory(harness);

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
});
