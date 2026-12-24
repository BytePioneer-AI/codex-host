import { describe, expect, it } from "vitest";

import {
  REMOTE_PEER_COLORS,
  REMOTE_PEER_SYNC_LINKS_MAX_BATCH,
  REMOTE_PEERS_METHODS,
  defaultRemotePeerColor,
  peerDelegationHostSummarySchema,
  remotePeerAddParamsSchema,
  remotePeerColorSchema,
  remotePeerEditableResultSchema,
  remotePeerIntroduceParamsSchema,
  remotePeerIntroduceResultSchema,
  remotePeerManifestSchema,
  remotePeerPairingReportSchema,
  remotePeerNodeIdSchema,
  remotePeerShareOriginSchema,
  remotePeerSummarySchema,
  remotePeerSyncLinksParamsSchema,
  remotePeerSyncMeshParamsSchema,
  remotePeerTestResultSchema,
  remotePeerUpdateParamsSchema,
  resolveRemotePeerColor,
  relayMigrateToV2ParamsSchema,
  relayMigrateToV2ResultSchema,
  RELAY_MIGRATE_TO_V2_METHOD,
  RELAY_MIGRATION_PROGRESS_EVENT,
  RELAY_V2_READY_EVENT,
} from "@codexhost/shared-contracts";

describe("remote peer host colors", () => {
  it("exports the restrained 7-color palette in canonical order", () => {
    expect(REMOTE_PEER_COLORS).toEqual([
      "blue",
      "purple",
      "cyan",
      "green",
      "amber",
      "rose",
      "slate",
    ]);
    for (const color of REMOTE_PEER_COLORS) {
      expect(remotePeerColorSchema.parse(color)).toBe(color);
    }
    expect(() => remotePeerColorSchema.parse("magenta")).toThrow();
  });

  it("keeps pairing opt-in and validates the credential-bearing request separately from public results", () => {
    const introduction = { origin: "https://a.example", token: "secret", expectedNodeId: "node-a" };
    expect(remotePeerIntroduceParamsSchema.parse({ ...introduction, name: " A " }).name).toBe("A");
    expect(
      remotePeerIntroduceParamsSchema.safeParse({ ...introduction, pairBack: true }).success,
    ).toBe(false);
    const result = {
      status: "updated",
      peerId: "a-1",
      hostId: "remote-peer:a-1",
      nodeId: "node-a",
    };
    expect(remotePeerIntroduceResultSchema.parse({ ...introduction, ...result })).toEqual(result);
    expect(remotePeerSyncMeshParamsSchema.parse({})).toEqual({});
    expect(
      remotePeerSyncMeshParamsSchema.safeParse({ peerIds: Array(65).fill("peer") }).success,
    ).toBe(false);
    expect(REMOTE_PEERS_METHODS.syncLinks).toBe("codexhost/remote-peers/syncLinks");
    expect(REMOTE_PEER_SYNC_LINKS_MAX_BATCH).toBe(256);
    expect(remotePeerSyncLinksParamsSchema.safeParse({}).success).toBe(false);
    expect(remotePeerSyncLinksParamsSchema.parse({ links: [] })).toEqual({ links: [] });
    expect(
      remotePeerSyncLinksParamsSchema.safeParse({
        links: [{ targetPeerId: "a-1", introducedHost: "a-1" }],
      }).success,
    ).toBe(false);
    expect(
      remotePeerSyncLinksParamsSchema.safeParse({
        links: [{ targetPeerId: "a-1", introducedHost: "local", mode: "ssh" }],
      }).success,
    ).toBe(false);
    expect(
      remotePeerSyncLinksParamsSchema.safeParse({
        links: Array.from({ length: REMOTE_PEER_SYNC_LINKS_MAX_BATCH + 1 }, (_, i) => ({
          targetPeerId: `peer-${i}`,
          introducedHost: "local",
        })),
      }).success,
    ).toBe(false);
    const add = {
      ...introduction,
      pairBack: true,
      meshPeerIds: ["a-1"],
      selfOrigin: "https://b.example",
    };
    expect(remotePeerAddParamsSchema.parse(add)).toMatchObject({
      pairBack: true,
      meshPeerIds: ["a-1"],
      selfOrigin: add.selfOrigin,
    });
    const report = {
      results: [
        {
          targetPeerId: "a-1",
          targetName: "A",
          introducedHost: "local",
          introducedName: "B",
          status: "skipped",
        },
      ],
    };
    expect(remotePeerPairingReportSchema.parse(report)).toEqual(report);
    const testResult = { ok: true, supportsPeerPairing: true, pairedBack: false, nodeId: "node-a" };
    expect(remotePeerTestResultSchema.parse(testResult)).toEqual(testResult);
  });

  it("assigns deterministic fallback colors per hostId and spreads across distinct hosts", () => {
    const first = defaultRemotePeerColor("remote-peer:us-vps");
    expect(REMOTE_PEER_COLORS).toContain(first);
    expect(defaultRemotePeerColor("remote-peer:us-vps")).toBe(first);

    const assigned = new Set(
      [
        "remote-peer:us-vps",
        "remote-peer:jp-box",
        "remote-peer:eu-dev",
        "remote-peer:mac-studio",
        "remote-peer:gpu-node-01",
        "remote-peer:gpu-node-02",
        "remote-peer:build-01",
        "remote-peer:build-02",
      ].map((hostId) => defaultRemotePeerColor(hostId)),
    );
    expect(assigned.size).toBeGreaterThan(2);
  });

  it("resolves explicit valid colors and falls back deterministically otherwise", () => {
    const hostId = "remote-peer:studio";
    const fallback = defaultRemotePeerColor(hostId);
    expect(resolveRemotePeerColor(hostId, "rose")).toBe("rose");
    expect(resolveRemotePeerColor(hostId, undefined)).toBe(fallback);
    expect(resolveRemotePeerColor(hostId, null)).toBe(fallback);
    expect(resolveRemotePeerColor(hostId, "not-a-color")).toBe(fallback);
  });

  it("validates optional color in add/summary schemas and nullable color in update schema", () => {
    expect(
      remotePeerAddParamsSchema.parse({
        connectionUrl: "https://peer.r.chost.dev/#token=abc",
        color: "cyan",
      }).color,
    ).toBe("cyan");
    expect(
      remotePeerUpdateParamsSchema.parse({
        peerId: "peer-1",
        color: "amber",
      }).color,
    ).toBe("amber");
    expect(
      remotePeerUpdateParamsSchema.parse({
        peerId: "peer-1",
        color: null,
      }).color,
    ).toBeNull();
    expect(
      remotePeerSummarySchema.parse({
        peerId: "peer-1",
        hostId: "remote-peer:peer-1",
        name: "Mac Studio",
        color: "green",
        origin: "https://peer.r.chost.dev",
        transportKind: "relay",
        encrypted: true,
        enabled: true,
        state: "connected",
        projectCount: 2,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }).color,
    ).toBe("green");
  });

  it("validates optional nodeId and anonymous peerNodes on manifest and host summaries", () => {
    expect(remotePeerNodeIdSchema.parse("node_a-01")).toBe("node_a-01");
    expect(() => remotePeerNodeIdSchema.parse("")).toThrow();
    expect(() => remotePeerNodeIdSchema.parse("bad/id")).toThrow();
    expect(() => remotePeerNodeIdSchema.parse("a".repeat(65))).toThrow();

    const baseManifest = {
      version: "0.26.1",
      platform: "darwin",
      hostname: "node-b",
      epoch: "epoch-1",
      projects: [],
    };
    // Legacy peer manifest without nodeId / peerNodes stays valid.
    expect(remotePeerManifestSchema.parse(baseManifest).nodeId).toBeUndefined();

    const withNodes = remotePeerManifestSchema.parse({
      ...baseManifest,
      nodeId: "node-b-uuid",
      capabilities: { peerPairing: 1 },
      peerNodes: {
        "remote-peer:peer-a": "node-a-uuid",
        "remote-peer:peer-c": "node-c-uuid",
      },
    });
    expect(withNodes.nodeId).toBe("node-b-uuid");
    expect(withNodes.capabilities).toEqual({ peerPairing: 1 });
    expect(withNodes.peerNodes).toEqual({
      "remote-peer:peer-a": "node-a-uuid",
      "remote-peer:peer-c": "node-c-uuid",
    });

    // Reject invalid peerNodes key, invalid nodeId value, and >128 entries.
    expect(() =>
      remotePeerManifestSchema.parse({
        ...baseManifest,
        peerNodes: { local: "node-a-uuid" },
      }),
    ).toThrow();
    expect(() =>
      remotePeerManifestSchema.parse({
        ...baseManifest,
        peerNodes: { "remote-peer:peer-a": "https://secret.example" },
      }),
    ).toThrow();
    const tooMany = Object.fromEntries(
      Array.from({ length: 129 }, (_, i) => [`remote-peer:p${i}`, `node-${i}`]),
    );
    expect(() => remotePeerManifestSchema.parse({ ...baseManifest, peerNodes: tooMany })).toThrow();

    expect(
      remotePeerSummarySchema.parse({
        peerId: "peer-1",
        hostId: "remote-peer:peer-1",
        nodeId: "node-b-uuid",
        name: "Mac Studio",
        origin: "https://peer.r.chost.dev",
        transportKind: "relay",
        encrypted: true,
        enabled: true,
        state: "connected",
        pairedBack: true,
        linkedPeerIds: ["peer-2"],
        projectCount: 0,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      }),
    ).toMatchObject({ nodeId: "node-b-uuid", pairedBack: true, linkedPeerIds: ["peer-2"] });

    expect(
      peerDelegationHostSummarySchema.parse({
        hostId: "remote-peer:peer-1",
        nodeId: "node-b-uuid",
        displayName: "Mac Studio",
        online: true,
        state: "connected",
        delegation: true,
        projects: [],
      }).nodeId,
    ).toBe("node-b-uuid");
  });

  it("validates backward-compatible Relay v2 shareOrigins and migration contracts", () => {
    const legacyOrigin = remotePeerShareOriginSchema.parse({
      kind: "relay",
      origin: "https://box.r.chost.dev",
    });
    expect(legacyOrigin.relayV2).toBeUndefined();

    const hostId = "a".repeat(26);
    const v2Origin = remotePeerShareOriginSchema.parse({
      kind: "relay",
      origin: `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${hostId}`,
      relayV2: {
        relayUrl: "https://ws.chost.dev",
        hostId,
      },
    });
    expect(v2Origin.relayV2?.hostId).toBe(hostId);

    const manifestWithV2 = remotePeerManifestSchema.parse({
      version: "0.42.0",
      platform: "darwin",
      hostname: "mac-studio",
      epoch: "epoch-v2",
      projects: [],
      shareOrigins: [v2Origin, legacyOrigin],
      capabilities: { peerPairing: 1, relayV2: 1 },
    });
    expect(manifestWithV2.capabilities?.relayV2).toBe(1);
    expect(manifestWithV2.shareOrigins).toHaveLength(2);

    expect(RELAY_MIGRATE_TO_V2_METHOD).toBe("codexhost/relay/migrateToV2");
    expect(RELAY_MIGRATION_PROGRESS_EVENT).toBe("codexhost/relay/migrationProgress");
    expect(RELAY_V2_READY_EVENT).toBe("codexhost/relay/v2Ready");

    const params = relayMigrateToV2ParamsSchema.parse({
      dryRun: false,
      upgradePeers: true,
      switchRemotePeers: true,
      kind: "official",
    });
    expect(params.upgradePeers).toBe(true);

    const result = relayMigrateToV2ResultSchema.parse({
      status: "partial",
      localV2Url: `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${hostId}&key=secret`,
      localV2ShareUrl: `https://app.chost.dev/#v=2&relay=https%3A%2F%2Fws.chost.dev&host=${hostId}`,
      localRelayUrl: "https://ws.chost.dev",
      localHostId: hostId,
      inspectedPeers: [
        {
          peerId: "peer-1",
          name: "Studio",
          transportKind: "relay",
          state: "connected",
          readiness: "online-v2-ready",
          usesLegacyRelayV1: true,
        },
        {
          peerId: "peer-2",
          name: "Laptop",
          transportKind: "relay",
          state: "offline",
          readiness: "offline-skipped",
        },
      ],
      upgradedPeers: [],
      migratedPeers: [{ peerId: "peer-1", name: "Studio", localToPeerMigrated: true }],
      skippedOfflinePeers: [{ peerId: "peer-2", name: "Laptop", reason: "Remote peer is offline" }],
      failedPeers: [],
    });
    expect(result.status).toBe("partial");
    expect(result.skippedOfflinePeers).toHaveLength(1);
  });

  it("validates getEditable results and SSH fields on remote-peers/update", () => {
    expect(REMOTE_PEERS_METHODS.getEditable).toBe("codexhost/remote-peers/getEditable");

    const standardEditable = remotePeerEditableResultSchema.parse({
      peerId: "peer-http",
      transportKind: "lan",
      connectionUrl: "http://192.168.1.5:4400/#token=secret-123",
      origin: "http://192.168.1.5:4400",
      token: "secret-123",
      futureField: "ignored",
    });
    expect(standardEditable).toEqual({
      peerId: "peer-http",
      transportKind: "lan",
      connectionUrl: "http://192.168.1.5:4400/#token=secret-123",
      origin: "http://192.168.1.5:4400",
      token: "secret-123",
    });

    const sshEditable = remotePeerEditableResultSchema.parse({
      peerId: "peer-ssh",
      transportKind: "ssh",
      ssh: {
        host: "gpu.example.com",
        port: 2222,
        user: "ubuntu",
        identityFile: "~/.ssh/id_ed25519",
        authMode: "key",
        keyInstalled: false,
      },
    });
    expect(sshEditable.ssh?.identityFile).toBe("~/.ssh/id_ed25519");

    const sshUpdate = remotePeerUpdateParamsSchema.parse({
      peerId: "peer-ssh",
      ssh: {
        host: "gpu-2.example.com",
        port: null,
        user: null,
        identityFile: "",
        authMode: "password",
      },
      password: "ephemeral-password",
      installAuthorizedKey: true,
      sessionId: "sess-edit-1",
    });
    expect(sshUpdate.ssh).toEqual({
      host: "gpu-2.example.com",
      port: null,
      user: null,
      identityFile: "",
      authMode: "password",
    });
    expect(sshUpdate.installAuthorizedKey).toBe(true);
    expect(sshUpdate.sessionId).toBe("sess-edit-1");
  });
});
