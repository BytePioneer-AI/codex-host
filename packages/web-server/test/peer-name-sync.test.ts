import { it } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  REMOTE_PEERS_METHODS as methods,
  remotePeerHostId,
  type RemotePeerManifest,
} from "@codexhost/shared-contracts";
import { DataDir } from "../src/store.ts";
import { EventHub, RpcRegistry } from "../src/transport.ts";
import { PeerHostStore, type PeerRecord } from "../src/peer-host-store.ts";
import { PeerHostManager } from "../src/peer-host-manager.ts";
import { PeerNameSyncTracker, type PeerNameSyncClient } from "../src/peer-name-sync.ts";
import { executeSshPeerUpdate, type ExecuteSshPeerUpdateDeps } from "../src/peer-host-editable.ts";
import type { PeerHostClient } from "../src/peer-host-client.ts";
import type { SshAskpassBroker } from "../src/peer-ssh-askpass.ts";
import type { SshTunnel } from "../src/peer-ssh-tunnel.ts";

function makeRecord(overrides: Partial<PeerRecord> = {}): PeerRecord {
  return {
    peerId: "peer-1",
    nodeId: "node-1",
    name: "Remote Box",
    origin: "http://192.168.1.10:4400",
    token: "tok-1",
    enabled: true,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeManifest(overrides: Partial<RemotePeerManifest> = {}): RemotePeerManifest {
  return {
    version: "1.0.0",
    epoch: "epoch-1",
    platform: "darwin",
    hostname: "公司Mac",
    defaultHostname: "Mac.local",
    nodeId: "node-1",
    homeDir: "/Users/test",
    projects: [],
    ...overrides,
  };
}

it("PeerHostStore persists followsRemoteName tri-state and keeps legacy records compatible", (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-peer-name-store-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const store = new PeerHostStore(data);

  store.save([
    makeRecord({ peerId: "peer-true", followsRemoteName: true }),
    makeRecord({ peerId: "peer-false", followsRemoteName: false }),
    makeRecord({ peerId: "peer-legacy" }),
  ]);

  const raw = JSON.parse(readFileSync(data.path("remote-peers-v1.json"), "utf8")) as Array<
    Record<string, unknown>
  >;
  assert.equal(raw.find((r) => r.peerId === "peer-true")?.followsRemoteName, true);
  assert.equal(raw.find((r) => r.peerId === "peer-false")?.followsRemoteName, false);
  assert.equal("followsRemoteName" in (raw.find((r) => r.peerId === "peer-legacy") ?? {}), false);

  const loaded = store.load();
  assert.equal(loaded.find((r) => r.peerId === "peer-true")?.followsRemoteName, true);
  assert.equal(loaded.find((r) => r.peerId === "peer-false")?.followsRemoteName, false);
  assert.equal(loaded.find((r) => r.peerId === "peer-legacy")?.followsRemoteName, undefined);
});

it("explicit local alias equal to defaultHostname stays locked across all sync paths", () => {
  const tracker = new PeerNameSyncTracker();
  const manifest = makeManifest({ hostname: "公司Mac", defaultHostname: "Mac.local" });
  const record = makeRecord({ name: "公司Mac", followsRemoteName: true });
  const client: PeerNameSyncClient = {
    hostId: remotePeerHostId(record.peerId),
    record,
    manifest,
  };

  tracker.applyLocalRename(client.record, "公司Mac", "Mac.local", manifest);
  client.record.name = "Mac.local";
  assert.equal(client.record.followsRemoteName, false);

  assert.equal(tracker.syncFromManifests([client]), false);
  assert.equal(client.record.name, "Mac.local");
  assert.equal(client.record.followsRemoteName, false);

  assert.deepEqual(
    tracker.syncFromAccountDevices([{ deviceId: "node-1", name: "公司Mac" }], [client]),
    [],
  );
  assert.equal(client.record.name, "Mac.local");
  assert.equal(client.record.followsRemoteName, false);

  assert.deepEqual(tracker.resolveIntroducedUpdate(client, manifest, "公司Mac"), {
    name: "Mac.local",
    followsRemoteName: false,
  });

  // Renaming back to the remote self-name re-enables tracking.
  tracker.applyLocalRename(client.record, "Mac.local", "公司Mac", manifest);
  assert.equal(client.record.followsRemoteName, true);
});

it("stale account directory never reverts a peer synced from an authoritative manifest", () => {
  const tracker = new PeerNameSyncTracker();

  // Case 1: manifest explicitly carries defaultHostname.
  const newClient: PeerNameSyncClient = {
    hostId: remotePeerHostId("peer-new"),
    record: makeRecord({ peerId: "peer-new", name: "旧名字", followsRemoteName: true }),
    manifest: makeManifest({ hostname: "新名字", defaultHostname: "Mac.local" }),
  };
  assert.equal(tracker.syncFromManifests([newClient]), true);
  assert.equal(newClient.record.name, "新名字");
  assert.deepEqual(
    tracker.syncFromAccountDevices([{ deviceId: "node-1", name: "旧名字" }], [newClient]),
    [],
  );
  assert.equal(newClient.record.name, "新名字");

  // Case 2: legacy manifest (no defaultHostname) actively changed while account directory lags.
  const legacyTracker = new PeerNameSyncTracker();
  const legacyClient: PeerNameSyncClient = {
    hostId: remotePeerHostId("peer-old"),
    record: makeRecord({ peerId: "peer-old", name: "Host-A", followsRemoteName: true }),
    manifest: makeManifest({ hostname: "Host-A", defaultHostname: undefined }),
  };
  legacyTracker.syncFromManifests([legacyClient]);
  legacyTracker.syncFromAccountDevices(
    [{ deviceId: "node-1", name: "Account-Old" }],
    [legacyClient],
  );
  assert.equal(legacyClient.record.name, "Account-Old");

  legacyClient.manifest = makeManifest({ hostname: "Host-B", defaultHostname: undefined });
  assert.equal(legacyTracker.syncFromManifests([legacyClient]), true);
  assert.equal(legacyClient.record.name, "Host-B");

  // Repeated manifest refresh must keep Host-B instead of flipping back to stale Account-Old.
  assert.equal(legacyTracker.syncFromManifests([legacyClient]), false);
  assert.equal(legacyClient.record.name, "Host-B");

  // Lagging account directory echoing the old name must not revert Host-B.
  assert.deepEqual(
    legacyTracker.syncFromAccountDevices(
      [{ deviceId: "node-1", name: "Account-Old" }],
      [legacyClient],
    ),
    [],
  );
  assert.equal(legacyClient.record.name, "Host-B");

  // A brand-new account directory name still syncs.
  assert.deepEqual(
    legacyTracker.syncFromAccountDevices(
      [{ deviceId: "node-1", name: "Account-New" }],
      [legacyClient],
    ),
    [legacyClient.hostId],
  );
  assert.equal(legacyClient.record.name, "Account-New");
});

it("executeSshPeerUpdate invokes applyLocalRename across no-change, disable, and connection-change branches", async () => {
  const manifest = makeManifest({ hostname: "SSH-Host", defaultHostname: "ssh-host.local" });
  const makeSshRecord = (overrides: Partial<PeerRecord> = {}): PeerRecord =>
    makeRecord({
      peerId: "peer-ssh",
      name: "SSH-Host",
      followsRemoteName: true,
      origin: "ssh://dev@example.com:22",
      transportKind: "ssh",
      ssh: { host: "example.com", port: 22, user: "dev", authMode: "auto" },
      ...overrides,
    });

  const runBranch = async (
    params: ExecuteSshPeerUpdateDeps["params"],
    expectedSavedName: string,
    expectedFollows: boolean | undefined,
  ) => {
    const tracker = new PeerNameSyncTracker();
    const initial = makeSshRecord();
    let saved: PeerRecord | undefined;
    const client = {
      hostId: remotePeerHostId(initial.peerId),
      record: initial,
      manifest,
      probe: async () => undefined,
      close: () => undefined,
    } as unknown as PeerHostClient;
    const tunnel = {
      open: async () => undefined,
      close: () => undefined,
    } as unknown as SshTunnel;

    await executeSshPeerUpdate({
      client,
      params,
      signal: undefined,
      localNodeId: "local-node",
      keysDir: "/tmp/keys",
      askpass: {} as SshAskpassBroker,
      sshRuntime: {
        handshakeImpl: async () => ({
          ok: true,
          latencyMs: 1,
          handshake: {
            token: "tok-next",
            port: 4400,
            nodeId: "node-1",
            version: "1.0.0",
            platform: "linux",
            hostname: "SSH-Host",
          },
        }),
      },
      peerNodeId: (c) => c.manifest?.nodeId ?? c.record.nodeId,
      isCurrentClient: () => true,
      assertUniquePeer: () => undefined,
      createTunnel: () => tunnel,
      createClient: (record) =>
        ({
          hostId: remotePeerHostId(record.peerId),
          record,
          manifest,
          probe: async () => undefined,
          close: () => undefined,
        }) as unknown as PeerHostClient,
      saveRecord: (_id, record) => {
        saved = record;
      },
      applyLocalRename: (record, prev, next, m) => tracker.applyLocalRename(record, prev, next, m),
      install: (record) => {
        client.record = record;
        return client;
      },
      bumpAndCancelReconnect: () => undefined,
      clearUpgrade: () => undefined,
      emitMetadataChanged: () => undefined,
      changed: () => undefined,
      summarize: (c) =>
        ({ peerId: c.record.peerId, hostId: c.hostId, name: c.record.name }) as never,
    });

    assert.equal(saved?.name, expectedSavedName);
    assert.equal(saved?.followsRemoteName, expectedFollows);
    assert.equal(
      tracker.syncFromManifests([{ hostId: client.hostId, record: saved!, manifest }]),
      false,
    );
    assert.equal(saved?.name, expectedSavedName);
  };

  // 1. Metadata-only rename (no connection change)
  await runBranch({ peerId: "peer-ssh", name: "ssh-host.local" }, "ssh-host.local", false);
  // 2. Disable + connection change
  await runBranch(
    { peerId: "peer-ssh", name: "My SSH Alias", enabled: false, ssh: { port: 2222 } },
    "My SSH Alias",
    false,
  );
  // 3. Enabled + connection change
  await runBranch({ peerId: "peer-ssh", name: "Prod SSH", ssh: { port: 2222 } }, "Prod SSH", false);
});

it("add and introduce lock custom aliases (including defaultHostname) to followsRemoteName=false", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "codexhost-peer-name-mgr-"));
  const data = new DataDir(root);
  const token = "tok-add-intro";
  let nodeCounter = 0;

  const server = createServer((req, res) => {
    if (req.headers.authorization !== "Bearer " + token) {
      res.writeHead(401).end();
      return;
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/peer/v1/manifest") {
      nodeCounter += 1;
      res.end(
        JSON.stringify({
          version: "1.0.0",
          epoch: "ep-1",
          platform: "darwin",
          hostname: "公司Mac",
          defaultHostname: "Mac.local",
          nodeId: `node-test-${nodeCounter}`,
          homeDir: root,
          projects: [],
        }),
      );
      return;
    }
    if (url.pathname === "/api/ch/v1/events") {
      res.writeHead(200);
      res.write(
        JSON.stringify({
          type: "hello",
          version: 1,
          cursor: { epoch: "ep-1", sequence: 1 },
          reset: true,
        }) + "\n",
      );
      return;
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const store = new PeerHostStore(data);
  const manager = new PeerHostManager(store, async () => [], new EventHub(root), {
    allowLoopback: true,
  });
  t.after(() => {
    manager.close();
    server.closeAllConnections();
    server.close();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = new RpcRegistry();
  manager.register(rpc);
  const authCtx = { local: true, credential: "local", release() {} };

  // remotePeers/add with custom name equal to defaultHostname
  const addRes = await rpc.dispatch(
    methods.add,
    { args: { origin, token, name: "Mac.local" } },
    authCtx,
  );
  assert.equal(addRes.ok, true);
  const added = store.load()[0];
  assert.equal(added?.name, "Mac.local");
  assert.equal(added?.followsRemoteName, false);
  manager.remove(added!.peerId);

  // introducePeer with custom alias equal to defaultHostname
  const introCustom = await manager.introducePeer({ origin, token, name: "Mac.local" });
  assert.equal(introCustom.status, "added");
  const introCustomRec = store.load().find((r) => r.peerId === introCustom.peerId);
  assert.equal(introCustomRec?.name, "Mac.local");
  assert.equal(introCustomRec?.followsRemoteName, false);
  manager.remove(introCustom.peerId);

  // introducePeer matching manifest.hostname sets followsRemoteName=true
  const introMatch = await manager.introducePeer({ origin, token, name: "公司Mac" });
  assert.equal(introMatch.status, "added");
  assert.equal(store.load().find((r) => r.peerId === introMatch.peerId)?.followsRemoteName, true);
  manager.remove(introMatch.peerId);

  // introducePeer with no name sets followsRemoteName=true
  const introAuto = await manager.introducePeer({ origin, token });
  assert.equal(introAuto.status, "added");
  const introAutoRec = store.load().find((r) => r.peerId === introAuto.peerId);
  assert.equal(introAutoRec?.name, "公司Mac");
  assert.equal(introAutoRec?.followsRemoteName, true);
});
