import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REMOTE_PEERS_METHODS, type RemotePeerManifest } from "@codexhost/shared-contracts";
import { PeerHostClient } from "../src/peer-host-client.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerHostStore, type PeerRecord } from "../src/peer-host-store.ts";
import { resolvePeerSwitchTarget } from "../src/peer-switch-target.ts";
import { SWITCH_TOKEN_SCRIPT, signInDocument } from "../src/auth-page.ts";
import type { PeerRelayV2Tunnel } from "../src/peer-relay-v2-tunnel.ts";
import type { SshTunnel } from "../src/peer-ssh-tunnel.ts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcError, RpcRegistry } from "../src/transport.ts";

const AUTH_CTX = {
  credential: "local",
  local: true,
  release() {},
};

function makeManifest(overrides: Partial<RemotePeerManifest> = {}): RemotePeerManifest {
  return {
    version: "0.50.0",
    platform: "darwin",
    hostname: "studio-mac.local",
    epoch: "epoch-1",
    projects: [],
    ...overrides,
  };
}

function makeClient(
  record: PeerRecord,
  state: PeerHostClient["state"],
  manifest?: RemotePeerManifest,
): PeerHostClient {
  const client = new PeerHostClient(record, () => {}, {
    allowLoopback: true,
    ...(manifest ? { initialManifest: manifest } : {}),
  });
  client.state = state;
  client.probe = async () => {
    // Hermetic test double: keep configured state without outbound network calls.
  };
  return client;
}

it("rejects unauthenticated switchTarget and never exposes tokens in remote-peers/list", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codexhost-switch-target-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new PeerHostStore(new DataDir(dir));
  const secretToken = "super-secret-peer-token-123456";
  store.save([
    {
      peerId: "peer-1",
      name: "Workstation",
      origin: "https://workstation.example.com",
      token: secretToken,
      enabled: true,
      transportKind: "custom",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
  ]);

  const manager = new PeerHostManager(store, async () => [], new EventHub(), {
    allowLoopback: true,
  });
  t.after(() => manager.close());

  const rpc = new RpcRegistry();
  manager.register(rpc, { localHostname: "MacBook-Pro.local" });

  // Unauthenticated switchTarget must be rejected.
  const unauth = await rpc.dispatch(REMOTE_PEERS_METHODS.switchTarget, {
    args: { peerId: "peer-1" },
  });
  assert.equal(unauth.ok, false);
  if (!unauth.ok) {
    assert.equal(unauth.error.code, "auth/required");
  }

  // list exposes localHostname and localClient, never the access token.
  const localListed = await rpc.dispatch(
    REMOTE_PEERS_METHODS.list,
    { args: {} },
    AUTH_CTX,
    undefined,
    false,
    undefined,
    undefined,
    true,
  );
  assert.equal(localListed.ok, true);
  if (localListed.ok) {
    const payload = localListed.value as {
      localHostname?: string;
      localClient?: boolean;
      peers: unknown[];
    };
    assert.equal(payload.localHostname, "MacBook-Pro.local");
    assert.equal(payload.localClient, true);
    assert.equal(JSON.stringify(payload).includes(secretToken), false);
  }

  const remoteListed = await rpc.dispatch(
    REMOTE_PEERS_METHODS.list,
    { args: {} },
    AUTH_CTX,
    undefined,
    true,
    undefined,
    undefined,
    true,
  );
  assert.equal(remoteListed.ok, true);
  if (remoteListed.ok) {
    const payload = remoteListed.value as { localClient?: boolean };
    assert.equal(payload.localClient, false);
  }
});

it("resolves direct, Relay v2, offline, disabled, and SSH switch targets with fragment credentials", async () => {
  const baseRecord: PeerRecord = {
    peerId: "p-direct",
    name: "Office Mac",
    origin: "https://office.example.com",
    token: "tok-direct-abc",
    enabled: true,
    transportKind: "custom",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };

  // Direct connected peer: token strictly in fragment, never query string.
  const direct = await resolvePeerSwitchTarget({
    client: makeClient(baseRecord, "connected", makeManifest()),
    isLocalClient: false,
  });
  assert.equal(direct.ok, true);
  assert.equal(direct.origin, "https://office.example.com");
  assert.equal(direct.url, "https://office.example.com/#token=tok-direct-abc");
  assert.equal(new URL(direct.url!).search, "");

  // Offline / disabled / auth-error peers are rejected without returning credentials.
  const offline = await resolvePeerSwitchTarget({
    client: makeClient(baseRecord, "offline"),
    isLocalClient: true,
  });
  assert.deepEqual(offline.ok, false);
  assert.equal(offline.reason, "offline");
  assert.equal(offline.url, undefined);

  const disabled = await resolvePeerSwitchTarget({
    client: makeClient({ ...baseRecord, enabled: false }, "connected"),
    isLocalClient: true,
  });
  assert.equal(disabled.ok, false);
  assert.equal(disabled.reason, "disabled");

  const authError = await resolvePeerSwitchTarget({
    client: makeClient(baseRecord, "auth-error"),
    isLocalClient: true,
  });
  assert.equal(authError.ok, false);
  assert.equal(authError.reason, "auth-error");

  // Relay v2 peer formats official app.chost.dev fragment URL.
  const relayRecord: PeerRecord = {
    ...baseRecord,
    peerId: "p-relay2",
    name: "Home Studio",
    origin: "relay-v2://aaaaaaaaaaaaaaaaaaaaaaaaaa@ws.chost.dev",
    token: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    transportKind: "relay-v2",
    relayV2: {
      relayUrl: "https://ws.chost.dev",
      hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
  };
  const relayRes = await resolvePeerSwitchTarget({
    client: makeClient(relayRecord, "connected", makeManifest()),
    isLocalClient: false,
  });
  assert.equal(relayRes.ok, true);
  assert.equal(relayRes.origin, "https://app.chost.dev");
  assert.equal(relayRes.transportKind, "relay-v2");
  assert.ok(relayRes.url?.startsWith("https://app.chost.dev/#"));
  assert.equal(new URL(relayRes.url!).search, "");

  // Relay v2 peer configured with wss:// official URL normalizes to https://app.chost.dev.
  const relayOfficialWssRes = await resolvePeerSwitchTarget({
    client: makeClient(
      {
        ...relayRecord,
        relayV2: {
          relayUrl: "wss://ws.chost.dev",
          hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
      },
      "connected",
      makeManifest(),
    ),
    isLocalClient: false,
  });
  assert.equal(relayOfficialWssRes.ok, true);
  assert.equal(relayOfficialWssRes.origin, "https://app.chost.dev");
  assert.ok(relayOfficialWssRes.url?.startsWith("https://app.chost.dev/#"));

  // Self-hosted Relay v2 with ws:// or wss:// normalizes to navigable http:// / https://
  // while preserving custom port, base path, and query parameters.
  const relayCustomWssRes = await resolvePeerSwitchTarget({
    client: makeClient(
      {
        ...relayRecord,
        relayV2: {
          relayUrl: "wss://relay.example.com:8443/sub/path?region=us",
          hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
      },
      "connected",
      makeManifest(),
    ),
    isLocalClient: false,
  });
  assert.equal(relayCustomWssRes.ok, true);
  assert.equal(relayCustomWssRes.origin, "https://relay.example.com:8443");
  assert.ok(
    relayCustomWssRes.url?.startsWith("https://relay.example.com:8443/sub/path/?region=us#"),
    relayCustomWssRes.url,
  );

  const relayCustomWsRes = await resolvePeerSwitchTarget({
    client: makeClient(
      {
        ...relayRecord,
        relayV2: {
          relayUrl: "ws://192.168.1.25:8787/relay?mode=lan",
          hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
      },
      "connected",
      makeManifest(),
    ),
    isLocalClient: false,
  });
  assert.equal(relayCustomWsRes.ok, true);
  assert.equal(relayCustomWsRes.origin, "http://192.168.1.25:8787");
  assert.ok(
    relayCustomWsRes.url?.startsWith("http://192.168.1.25:8787/relay/?mode=lan#"),
    relayCustomWsRes.url,
  );

  // Self-hosted pinned Relay v2 peer:
  // - local client reuses/establishes the SPKI-pinned local loopback PeerRelayV2Tunnel
  // - remote client never receives 127.0.0.1 and still gets the navigable Relay v2 entry URL
  const syntheticPin = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
  const pinnedRelayRecord: PeerRecord = {
    ...relayRecord,
    peerId: "p-relay2-pinned",
    name: "Home Self-Hosted",
    origin: "relay-v2://aaaaaaaaaaaaaaaaaaaaaaaaaa@203.0.113.10:8443",
    relayV2: {
      relayUrl: "https://203.0.113.10:8443",
      hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
      pin: syntheticPin,
    },
  };
  let relayLivePort: number | undefined;
  let relayEnsured = 0;
  const fakeRelayTunnel = {
    livePort: () => relayLivePort,
    ensureConnected: async () => {
      relayEnsured += 1;
      relayLivePort = 54322;
      return relayLivePort;
    },
  } as unknown as PeerRelayV2Tunnel;

  const relayLocal = await resolvePeerSwitchTarget({
    client: makeClient(pinnedRelayRecord, "connected", makeManifest()),
    relayV2Tunnel: fakeRelayTunnel,
    isLocalClient: true,
  });
  assert.equal(relayEnsured, 1);
  assert.equal(relayLocal.ok, true);
  assert.equal(relayLocal.viaLocalTunnel, true);
  assert.equal(relayLocal.transportKind, "relay-v2");
  assert.equal(relayLocal.origin, "http://127.0.0.1:54322");
  assert.equal(
    relayLocal.url,
    `http://127.0.0.1:54322/#token=${encodeURIComponent(pinnedRelayRecord.token)}`,
  );

  // Subsequent local switches reuse the already-bound loopback port without re-dialing.
  const relayLocalReuse = await resolvePeerSwitchTarget({
    client: makeClient(pinnedRelayRecord, "connected", makeManifest()),
    relayV2Tunnel: fakeRelayTunnel,
    isLocalClient: true,
  });
  assert.equal(relayEnsured, 1);
  assert.equal(relayLocalReuse.ok, true);
  assert.equal(relayLocalReuse.viaLocalTunnel, true);
  assert.equal(relayLocalReuse.origin, "http://127.0.0.1:54322");

  const relayRemote = await resolvePeerSwitchTarget({
    client: makeClient(pinnedRelayRecord, "connected", makeManifest()),
    relayV2Tunnel: fakeRelayTunnel,
    isLocalClient: false,
  });
  assert.equal(relayRemote.ok, true);
  assert.equal(relayRemote.viaLocalTunnel, false);
  assert.equal(relayRemote.origin, "https://203.0.113.10:8443");
  assert.ok(relayRemote.url?.startsWith("https://203.0.113.10:8443/#"), relayRemote.url);
  assert.ok(relayRemote.url?.includes(syntheticPin));

  // Local Relay v2 tunnel handshake failures fail closed even if a loopback port was already bound.
  let boundBeforeFailure: number | undefined;
  const failingOfflineRelayTunnel = {
    livePort: () => boundBeforeFailure,
    ensureConnected: async () => {
      boundBeforeFailure = 54323;
      throw new RpcError("remote/offline", "Remote peer is offline on Relay v2");
    },
  } as unknown as PeerRelayV2Tunnel;
  const relayTunnelOffline = await resolvePeerSwitchTarget({
    client: makeClient(pinnedRelayRecord, "connected", makeManifest()),
    relayV2Tunnel: failingOfflineRelayTunnel,
    isLocalClient: true,
  });
  assert.equal(relayTunnelOffline.ok, false);
  assert.equal(relayTunnelOffline.reason, "offline");
  assert.equal(relayTunnelOffline.url, undefined);

  const failingAuthRelayTunnel = {
    livePort: () => undefined,
    ensureConnected: async () => {
      throw new RpcError("remote/auth-error", "Remote peer rejected the access token");
    },
  } as unknown as PeerRelayV2Tunnel;
  const relayTunnelAuthErr = await resolvePeerSwitchTarget({
    client: makeClient(pinnedRelayRecord, "connected", makeManifest()),
    relayV2Tunnel: failingAuthRelayTunnel,
    isLocalClient: true,
  });
  assert.equal(relayTunnelAuthErr.ok, false);
  assert.equal(relayTunnelAuthErr.reason, "auth-error");
  assert.equal(relayTunnelAuthErr.url, undefined);

  // SSH peer advertising a standalone Relay v2 Web shell origin preserves that entry URL.
  const sshRelayShareRes = await resolvePeerSwitchTarget({
    client: makeClient(
      {
        ...baseRecord,
        peerId: "p-ssh-relay",
        name: "Lab Box",
        origin: "ssh://dev@lab.internal:22",
        token: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        transportKind: "ssh",
        ssh: { host: "lab.internal", user: "dev", port: 22, authMode: "auto" },
      },
      "connected",
      makeManifest({
        shareOrigins: [
          {
            origin: "https://shell.lab.example.com/portal",
            kind: "relay",
            relayV2: {
              relayUrl: "wss://relay.lab.example.com",
              hostId: "aaaaaaaaaaaaaaaaaaaaaaaaaa",
            },
          },
        ],
      }),
    ),
    isLocalClient: false,
  });
  assert.equal(sshRelayShareRes.ok, true);
  assert.equal(sshRelayShareRes.origin, "https://shell.lab.example.com");
  assert.ok(
    sshRelayShareRes.url?.startsWith("https://shell.lab.example.com/portal/#"),
    sshRelayShareRes.url,
  );

  // SSH-only peer without shareOrigins:
  // - local client establishes/reuses loopback SSH tunnel
  // - remote client is refused with requires-remote-access and never receives 127.0.0.1
  const sshRecord: PeerRecord = {
    ...baseRecord,
    peerId: "p-ssh",
    name: "GPU Box",
    origin: "ssh://dev@gpu.internal:22",
    token: "tok-ssh-xyz",
    transportKind: "ssh",
    ssh: { host: "gpu.internal", user: "dev", port: 22, authMode: "auto" },
  };
  let livePort: number | undefined;
  let ensured = 0;
  const fakeTunnel = {
    livePort: () => livePort,
    ensureConnected: async () => {
      ensured += 1;
      livePort = 54321;
    },
  } as unknown as SshTunnel;

  const sshLocal = await resolvePeerSwitchTarget({
    client: makeClient(sshRecord, "connected", makeManifest({ shareOrigins: [] })),
    tunnel: fakeTunnel,
    isLocalClient: true,
  });
  assert.equal(ensured, 1);
  assert.equal(sshLocal.ok, true);
  assert.equal(sshLocal.viaLocalTunnel, true);
  assert.equal(sshLocal.origin, "http://127.0.0.1:54321");
  assert.equal(sshLocal.url, "http://127.0.0.1:54321/#token=tok-ssh-xyz");

  const sshRemoteBlocked = await resolvePeerSwitchTarget({
    client: makeClient(sshRecord, "connected", makeManifest({ shareOrigins: [] })),
    tunnel: fakeTunnel,
    isLocalClient: false,
  });
  assert.equal(sshRemoteBlocked.ok, false);
  assert.equal(sshRemoteBlocked.reason, "requires-remote-access");
  assert.equal(sshRemoteBlocked.url, undefined);

  // SSH peer WITH external shareOrigins works for remote clients via shareOrigin.
  const sshRemoteShare = await resolvePeerSwitchTarget({
    client: makeClient(
      sshRecord,
      "connected",
      makeManifest({
        shareOrigins: [{ origin: "https://gpu.ts.net", kind: "tailscale-https" }],
      }),
    ),
    tunnel: fakeTunnel,
    isLocalClient: false,
  });
  assert.equal(sshRemoteShare.ok, true);
  assert.equal(sshRemoteShare.viaLocalTunnel, false);
  assert.equal(sshRemoteShare.origin, "https://gpu.ts.net");
  assert.equal(sshRemoteShare.url, "https://gpu.ts.net/#token=tok-ssh-xyz");
});

it("embeds credential-free #return= persistence into auth landing scripts", () => {
  assert.ok(SWITCH_TOKEN_SCRIPT.includes("codexhost.computerSwitcher.returnTarget.v1"));
  assert.ok(SWITCH_TOKEN_SCRIPT.includes('p.get("return")'));
  const doc = signInDocument({
    headers: { "accept-language": "en", host: "127.0.0.1:4400" },
    socket: { remoteAddress: "127.0.0.1", localPort: 4400 },
  } as never);
  assert.ok(doc.includes("codexhost.computerSwitcher.returnTarget.v1"));
  assert.ok(doc.includes('p.get("return")'));
});
