import { describe, expect, it } from "vitest";
import {
  remotePeerEditableResultSchema,
  remotePeerListResultSchema,
  remotePeerListSshConfigHostsResultSchema,
  remotePeerSshAuthPromptSchema,
  remotePeerSshInstallResultSchema,
  remotePeerSshTestResultSchema,
  remotePeerSummarySchema,
  type RemotePeerListResult,
  type RemotePeerSummary,
} from "@codexhost/shared-contracts";
import {
  DEFAULT_SSH_USER,
  formatPeerEndpointDisplay,
  isSshCodexhostInstallRequired,
  parseRemotePeerEditableResult,
  parseRemotePeerListResultWithSsh,
  parseRemotePeerSummaryWithSsh,
  parseSshAuthPromptEvent,
  parseSshInstallResult,
  parseSshListConfigHostsResult,
  parseSshTestResult,
  REMOTE_PEER_SSH_ERROR_CODES,
  resolveSshUser,
  sshConfigHostFields,
} from "../src/client/ssh-peer-contracts.ts";

const VALID_RELAY_V2_HOST_ID = "abcdefghijklmnop2345672345";
const VALID_RELAY_V2_PIN = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

function makeBasePeer(overrides: Partial<RemotePeerSummary> = {}): RemotePeerSummary {
  const peerId = overrides.peerId ?? "peer-01";
  return {
    peerId,
    hostId: `remote-peer:${peerId}`,
    name: "Studio Mac",
    origin: "https://studio.example.test",
    transportKind: "custom",
    encrypted: true,
    enabled: true,
    state: "connected",
    projectCount: 2,
    createdAt: "2026-12-10T10:00:00.000Z",
    updatedAt: "2026-12-11T08:00:00.000Z",
    ...overrides,
  };
}

describe("resolveSshUser", () => {
  it("uses the default root username when host has no user prefix", () => {
    expect(resolveSshUser(DEFAULT_SSH_USER, undefined)).toBe("root");
  });

  it("lets a parsed user@host prefix override an empty or default root input", () => {
    expect(resolveSshUser("", "ubuntu")).toBe("ubuntu");
    expect(resolveSshUser(DEFAULT_SSH_USER, "ubuntu")).toBe("ubuntu");
  });

  it("preserves an explicit non-default username over parsed user@host", () => {
    expect(resolveSshUser("admin", "ubuntu")).toBe("admin");
  });

  it("omits user when explicitly cleared so OpenSSH falls back to system user or ssh config", () => {
    expect(resolveSshUser("", undefined)).toBeUndefined();
    expect(resolveSshUser("   ", undefined)).toBeUndefined();
  });
});

describe("isSshCodexhostInstallRequired", () => {
  it("returns true only for explicit missing or outdated codexhost error codes", () => {
    expect(isSshCodexhostInstallRequired(REMOTE_PEER_SSH_ERROR_CODES.codexhostMissing)).toBe(true);
    expect(isSshCodexhostInstallRequired(REMOTE_PEER_SSH_ERROR_CODES.codexhostOutdated)).toBe(true);
  });

  it("returns false for auth, network, timeout, and unknown SSH errors", () => {
    for (const code of [
      undefined,
      "",
      "remote/auth-error",
      "remote/ssh-unreachable",
      "remote/ssh-timeout",
      "remote/ssh-failed",
      "remote/ssh-binary-missing",
    ]) {
      expect(isSshCodexhostInstallRequired(code)).toBe(false);
    }
  });
});

describe("parseRemotePeerSummaryWithSsh and parseRemotePeerListResultWithSsh", () => {
  it("parses real web-server remote-peers/list payloads across states, transports, upgrades, and relay-v2 metadata", () => {
    const connectedLanPeer: RemotePeerSummary = makeBasePeer({
      peerId: "550e8400-e29b-41d4-a716-446655440000",
      hostId: "remote-peer:550e8400-e29b-41d4-a716-446655440000",
      nodeId: "node_alpha-1",
      name: "Mac Studio",
      color: "blue",
      origin: "http://192.168.1.42:4771",
      transportKind: "lan",
      encrypted: false,
      enabled: true,
      state: "connected",
      supportsPeerPairing: true,
      supportsSshPeerPairing: true,
      supportsSelfUpdate: true,
      supportsProjectlessWorkspaces: true,
      supportsRelayV2: true,
      pairedBack: true,
      linkedPeerIds: ["peer-relay-v2", "peer-ssh-prod"],
      latencyMs: 14,
      version: "0.42.0",
      platform: "darwin",
      hostname: "mac-studio.local",
      homeDir: "/Users/alice",
      projectCount: 5,
      shareOrigins: [
        { origin: "http://192.168.1.42:4771", kind: "lan" },
        {
          origin: `https://relay.chost.dev/#v=2&host=${VALID_RELAY_V2_HOST_ID}`,
          kind: "relay",
          relayV2: {
            relayUrl: "  https://relay.chost.dev  ",
            hostId: VALID_RELAY_V2_HOST_ID,
            pin: VALID_RELAY_V2_PIN,
          },
        },
      ],
      upgrade: {
        phase: "downloading",
        path: "peer-api",
        targetVersion: "0.43.0",
        previousVersion: "0.42.0",
        installation: "npm",
        downloadedBytes: 2048,
        totalBytes: 8192,
        npmDownload: { completed: 3, total: 10 },
        updatedAt: 1765432100,
      },
    });

    const relayV2Peer: RemotePeerSummary = makeBasePeer({
      peerId: "peer-relay-v2",
      hostId: "remote-peer:peer-relay-v2",
      name: "Cloud Relay Host",
      color: "purple",
      origin: `relay-v2://${VALID_RELAY_V2_HOST_ID}@relay.chost.dev`,
      transportKind: "relay-v2",
      relayV2: {
        relayUrl: "https://relay.chost.dev",
        hostId: VALID_RELAY_V2_HOST_ID,
        pin: VALID_RELAY_V2_PIN,
      },
      encrypted: true,
      enabled: true,
      state: "connected",
      supportsRelayV2: true,
      latencyMs: 68,
      version: "0.42.1",
      platform: "linux",
      hostname: "cloud-runner",
      homeDir: "/home/dev",
      projectCount: 3,
    });

    const sshPeer: RemotePeerSummary = makeBasePeer({
      peerId: "peer-ssh-prod",
      hostId: "remote-peer:peer-ssh-prod",
      nodeId: "node-ssh-01",
      name: "Prod GPU Box",
      color: "green",
      origin: "ssh://ubuntu@gpu.example.com:2222",
      transportKind: "ssh",
      ssh: {
        host: "gpu.example.com",
        port: 2222,
        user: "ubuntu",
        authMode: "key",
        keyInstalled: true,
      },
      encrypted: true,
      enabled: true,
      state: "connected",
      supportsSelfUpdate: true,
      latencyMs: 31,
      version: "0.41.0",
      platform: "linux",
      hostname: "gpu-01",
      homeDir: "/home/ubuntu",
      projectCount: 4,
      upgrade: {
        phase: "restarting",
        path: "ssh",
        targetVersion: "0.42.0",
        previousVersion: "0.41.0",
        updatedAt: 1765432200,
      },
    });

    // Disabled peer matches PeerHostClient.summary() in-process shape (explicit undefined optional fields).
    const disabledPeer: RemotePeerSummary = {
      peerId: "peer-disabled",
      hostId: "remote-peer:peer-disabled",
      name: "Dormant Laptop",
      origin: "https://laptop.ts.net",
      transportKind: "tailscale",
      encrypted: true,
      enabled: false,
      state: "disabled",
      version: undefined,
      platform: undefined,
      hostname: undefined,
      homeDir: undefined,
      latencyMs: undefined,
      lastError: undefined,
      projectCount: 0,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-09T00:00:00.000Z",
    };

    const offlinePeer: RemotePeerSummary = makeBasePeer({
      peerId: "peer-offline",
      hostId: "remote-peer:peer-offline",
      name: "Home Mini",
      origin: "https://home.r.chost.dev",
      transportKind: "relay",
      encrypted: true,
      enabled: true,
      state: "offline",
      lastError: "Remote peer manifest unavailable (ECONNREFUSED)",
      projectCount: 0,
    });

    const authErrorPeer: RemotePeerSummary = makeBasePeer({
      peerId: "peer-auth-error",
      hostId: "remote-peer:peer-auth-error",
      name: "Rotated Token Host",
      origin: "https://rotated.example.test",
      transportKind: "custom",
      encrypted: true,
      enabled: true,
      state: "auth-error",
      lastError: "Remote peer rejected the access token",
      projectCount: 0,
    });

    const connectingPeer: RemotePeerSummary = makeBasePeer({
      peerId: "peer-connecting",
      hostId: "remote-peer:peer-connecting",
      name: "Booting Node",
      origin: "ssh://devbox:22",
      transportKind: "ssh",
      ssh: { host: "devbox", authMode: "password", keyInstalled: false },
      encrypted: true,
      enabled: true,
      state: "connecting",
      projectCount: 0,
      upgrade: {
        phase: "failed",
        path: "ssh",
        updatedVersion: "0.42.0",
        error: "Remote npm install failed",
        updatedAt: 1765432300,
      },
    });

    const relayV2NoPinPeer: RemotePeerSummary = makeBasePeer({
      peerId: "peer-relay-v2-official",
      hostId: "remote-peer:peer-relay-v2-official",
      name: "Official Relay Peer",
      origin: `relay-v2://${VALID_RELAY_V2_HOST_ID}@relay.chost.dev`,
      transportKind: "relay-v2",
      relayV2: {
        relayUrl: "https://relay.chost.dev",
        hostId: VALID_RELAY_V2_HOST_ID,
      },
      encrypted: true,
      enabled: true,
      state: "connected",
      projectCount: 1,
    });

    const listPayload: RemotePeerListResult = {
      localPlatform: "darwin",
      localVersion: "0.42.0",
      latestVersion: "0.43.0",
      peers: [
        connectedLanPeer,
        relayV2Peer,
        relayV2NoPinPeer,
        sshPeer,
        disabledPeer,
        offlinePeer,
        authErrorPeer,
        connectingPeer,
      ],
    };

    const zodParsed = remotePeerListResultSchema.parse(listPayload);
    const lightweightParsed = parseRemotePeerListResultWithSsh(listPayload);
    expect(lightweightParsed).toEqual(zodParsed);

    // Also verify JSON round-tripped wire payload (omitted undefined keys) and null latestVersion.
    const wirePayload = JSON.parse(
      JSON.stringify({ ...listPayload, latestVersion: null }),
    ) as unknown;
    expect(parseRemotePeerListResultWithSsh(wirePayload)).toEqual(
      remotePeerListResultSchema.parse(wirePayload),
    );
  });

  it("strips unknown keys and matches remotePeerSummarySchema output", () => {
    const withExtra = {
      ...makeBasePeer(),
      unexpectedField: "should-be-stripped",
    };
    const parsed = parseRemotePeerSummaryWithSsh(withExtra);
    expect(parsed).toEqual(remotePeerSummarySchema.parse(withExtra));
    expect("unexpectedField" in parsed).toBe(false);
  });

  it.each([
    [
      "legacy id without peerId",
      {
        id: "peer-01",
        hostId: "remote-peer:peer-01",
        name: "Bad",
        origin: "https://example.test",
        transportKind: "custom",
        encrypted: true,
        enabled: true,
        state: "connected",
        projectCount: 0,
        createdAt: "2026-12-10T00:00:00.000Z",
        updatedAt: "2026-12-10T00:00:00.000Z",
      },
    ],
    ["invalid peerId pattern", makeBasePeer({ peerId: "bad peer!" })],
    ["invalid hostId prefix", makeBasePeer({ hostId: "local" })],
    ["empty name", makeBasePeer({ name: "" })],
    ["empty origin", makeBasePeer({ origin: "" })],
    ["unknown transportKind", { ...makeBasePeer(), transportKind: "carrier-pigeon" }],
    ["unknown state", { ...makeBasePeer(), state: "disconnected" }],
    ["unknown color", { ...makeBasePeer(), color: "neon-pink" }],
    ["non-boolean encrypted", { ...makeBasePeer(), encrypted: "yes" }],
    ["non-boolean enabled", { ...makeBasePeer(), enabled: 1 }],
    ["negative projectCount", makeBasePeer({ projectCount: -1 })],
    ["float projectCount", makeBasePeer({ projectCount: 1.5 })],
    ["missing createdAt", { ...makeBasePeer(), createdAt: undefined }],
    ["invalid ssh empty host", { ...makeBasePeer(), ssh: { host: "", authMode: "auto" } }],
    [
      "invalid ssh port out of range",
      { ...makeBasePeer(), ssh: { host: "box", port: 70000, authMode: "auto" } },
    ],
    ["invalid ssh authMode", { ...makeBasePeer(), ssh: { host: "box", authMode: "kerberos" } }],
    [
      "invalid relayV2 hostId",
      {
        ...makeBasePeer({ transportKind: "relay-v2" }),
        relayV2: { relayUrl: "https://relay.chost.dev", hostId: "too-short" },
      },
    ],
    [
      "invalid relayV2 pin",
      {
        ...makeBasePeer({ transportKind: "relay-v2" }),
        relayV2: {
          relayUrl: "https://relay.chost.dev",
          hostId: VALID_RELAY_V2_HOST_ID,
          pin: "bad",
        },
      },
    ],
    [
      "invalid shareOrigin kind",
      { ...makeBasePeer(), shareOrigins: [{ origin: "https://a.test", kind: "virtual" }] },
    ],
    [
      "invalid upgrade totalBytes zero",
      {
        ...makeBasePeer(),
        upgrade: { phase: "downloading", path: "peer-api", totalBytes: 0, updatedAt: 100 },
      },
    ],
    [
      "invalid upgrade path",
      {
        ...makeBasePeer(),
        upgrade: { phase: "starting", path: "manual", updatedAt: 100 },
      },
    ],
    ["invalid linkedPeerIds entry", makeBasePeer({ linkedPeerIds: ["bad id"] })],
    ["negative latencyMs", makeBasePeer({ latencyMs: -5 })],
  ])("rejects invalid RemotePeerSummary (%s) in parity with Zod", (_label, candidate) => {
    expect(remotePeerSummarySchema.safeParse(candidate).success).toBe(false);
    expect(() => parseRemotePeerSummaryWithSsh(candidate)).toThrow(TypeError);
  });

  it("rejects malformed remote-peers/list envelopes", () => {
    for (const bad of [
      null,
      {},
      { peers: "not-an-array" },
      { peers: [], localPlatform: 123 },
      { peers: [], localVersion: 42 },
      { peers: [], latestVersion: { v: "1.0.0" } },
    ]) {
      expect(remotePeerListResultSchema.safeParse(bad).success).toBe(false);
      expect(() => parseRemotePeerListResultWithSsh(bad)).toThrow(TypeError);
    }
  });
});

describe("parseSshListConfigHostsResult", () => {
  it("parses valid SSH config host entries matching remotePeerListSshConfigHostsResultSchema", () => {
    const payload = {
      hosts: [
        {
          alias: "prod-gpu",
          hostName: "10.0.0.12",
          user: "ubuntu",
          port: 2222,
          identityFile: "/Users/alice/.ssh/id_ed25519",
        },
        { alias: "simple-box" },
      ],
    };
    expect(parseSshListConfigHostsResult(payload)).toEqual(
      remotePeerListSshConfigHostsResultSchema.parse(payload),
    );
  });

  it("replaces the previous SSH login when selecting a configured host", () => {
    const previous = { user: "other", port: "22", password: "previous input" };
    const selected = sshConfigHostFields({
      alias: "studio",
      hostName: "studio.example.test",
      user: "tester",
      port: 2202,
      identityFile: "C:\\Demo Keys\\id_ed25519",
    });
    expect({ ...previous, ...selected }).toEqual({
      host: "studio",
      user: "tester",
      port: "2202",
      identityFile: "C:\\Demo Keys\\id_ed25519",
      password: "",
    });
  });

  it("omits out-of-range ports and skips invalid host entries", () => {
    expect(
      parseSshListConfigHostsResult({
        hosts: [
          { alias: "   " },
          { alias: "valid-zero-port", port: 0 },
          { alias: "valid-high-port", port: 70000 },
          { alias: "valid-ok", port: 22, hostName: "box.internal" },
        ],
      }),
    ).toEqual({
      hosts: [
        { alias: "valid-zero-port" },
        { alias: "valid-high-port" },
        { alias: "valid-ok", port: 22, hostName: "box.internal" },
      ],
    });
    expect(parseSshListConfigHostsResult(null)).toEqual({ hosts: [] });
  });
});

describe("parseSshTestResult", () => {
  it("parses real SSH test success and error payloads matching remotePeerSshTestResultSchema", () => {
    const payloads = [
      {
        ok: true,
        codexhostInstalled: true,
        version: "0.42.0",
        nodeId: "node_remote_1",
        platform: "linux",
        hostname: "gpu-box",
        latencyMs: 84,
      },
      {
        ok: false,
        codexhostInstalled: false,
        latencyMs: 52,
        errorCode: "remote/ssh-codexhost-missing",
        error: "codexhost is not installed on remote host",
      },
      {
        ok: false,
        codexhostInstalled: true,
        nodeId: "node_self",
        version: "0.42.0",
        platform: "darwin",
        hostname: "local-mac",
        latencyMs: 12,
        errorCode: "remote/self-pair",
        error: "Cannot pair this server with itself",
      },
    ];
    for (const payload of payloads) {
      expect(parseSshTestResult(payload)).toEqual(remotePeerSshTestResultSchema.parse(payload));
    }
  });

  it("rejects malformed SSH test results", () => {
    for (const bad of [
      null,
      {},
      { ok: true },
      { ok: "true", codexhostInstalled: true },
      { ok: true, codexhostInstalled: true, latencyMs: -1 },
      { ok: true, codexhostInstalled: true, latencyMs: 12.5 },
      { ok: true, codexhostInstalled: true, nodeId: "invalid node!" },
    ]) {
      expect(remotePeerSshTestResultSchema.safeParse(bad).success).toBe(false);
      expect(() => parseSshTestResult(bad)).toThrow(TypeError);
    }
  });
});

describe("parseSshInstallResult", () => {
  it("parses real SSH install payloads matching remotePeerSshInstallResultSchema", () => {
    const payloads = [
      { ok: true, version: "0.42.0", message: "Installed @codexhost/cli (0.42.0)" },
      { ok: false, message: "Node.js and npm are required on the remote host" },
      { ok: true },
    ];
    for (const payload of payloads) {
      expect(parseSshInstallResult(payload)).toEqual(
        remotePeerSshInstallResultSchema.parse(payload),
      );
    }
  });

  it("rejects malformed SSH install results", () => {
    for (const bad of [
      null,
      {},
      { ok: "yes" },
      { ok: true, version: 123 },
      { ok: false, message: 0 },
    ]) {
      expect(remotePeerSshInstallResultSchema.safeParse(bad).success).toBe(false);
      expect(() => parseSshInstallResult(bad)).toThrow(TypeError);
    }
  });
});

describe("parseSshAuthPromptEvent", () => {
  it("parses all real askpass prompt kinds matching remotePeerSshAuthPromptSchema", () => {
    const kinds = ["host-key", "password", "passphrase", "otp", "generic"] as const;
    for (const kind of kinds) {
      const payload = {
        promptId: `prompt-${kind}`,
        sessionId: "sess-123",
        peerId: "peer-ssh-prod",
        host: "gpu.example.com",
        kind,
        prompt: `Enter ${kind}:`,
        echo: kind === "host-key",
      };
      expect(parseSshAuthPromptEvent(payload)).toEqual(
        remotePeerSshAuthPromptSchema.parse(payload),
      );
    }

    const minimal = {
      promptId: "prompt-min",
      host: "gpu.example.com",
      kind: "password" as const,
      prompt: "Password:",
      echo: false,
    };
    expect(parseSshAuthPromptEvent(minimal)).toEqual(remotePeerSshAuthPromptSchema.parse(minimal));
  });

  it("returns null for malformed SSH auth prompt events", () => {
    for (const bad of [
      null,
      { promptId: "", host: "h", kind: "password", prompt: "p", echo: false },
      { promptId: "id", host: "", kind: "password", prompt: "p", echo: false },
      { promptId: "id", host: "h", kind: "password", prompt: "", echo: false },
      { promptId: "id", host: "h", kind: "unknown", prompt: "p", echo: false },
      { promptId: "id", host: "h", kind: "password", prompt: "p", echo: "no" },
      { promptId: "id", host: "h", kind: "password", prompt: "p", echo: false, sessionId: "" },
      { promptId: "id", host: "h", kind: "password", prompt: "p", echo: false, peerId: "bad id!" },
    ]) {
      expect(remotePeerSshAuthPromptSchema.safeParse(bad).success).toBe(false);
      expect(parseSshAuthPromptEvent(bad)).toBeNull();
    }
  });
});

describe("formatPeerEndpointDisplay", () => {
  it("hides official Relay v2 domain and keeps custom host for self-hosted Relay v2", () => {
    const officialPeer = makeBasePeer({
      origin: `relay-v2://${VALID_RELAY_V2_HOST_ID}@ws.chost.dev`,
      transportKind: "relay-v2",
      relayV2: {
        relayUrl: "https://ws.chost.dev",
        hostId: VALID_RELAY_V2_HOST_ID,
      },
    });
    expect(formatPeerEndpointDisplay(officialPeer, { officialRelayLabel: "官方中转" })).toBe(
      "官方中转",
    );
    expect(formatPeerEndpointDisplay(officialPeer, { officialRelayLabel: "Official relay" })).toBe(
      "Official relay",
    );
    expect(formatPeerEndpointDisplay(officialPeer)).toBe("");

    const selfHostedPeer = makeBasePeer({
      origin: `relay-v2://${VALID_RELAY_V2_HOST_ID}@relay.example.com:18443`,
      transportKind: "relay-v2",
      relayV2: {
        relayUrl: "https://relay.example.com:18443",
        hostId: VALID_RELAY_V2_HOST_ID,
      },
    });
    expect(
      formatPeerEndpointDisplay(selfHostedPeer, { officialRelayLabel: "Official relay" }),
    ).toBe("relay.example.com:18443");
  });
});

describe("parseRemotePeerEditableResult", () => {
  it("parses standard, Relay v2, and SSH editable payloads in parity with Zod", () => {
    const payloads = [
      {
        peerId: "peer-http",
        transportKind: "lan",
        connectionUrl: "http://192.168.1.42:4400/#token=tok-abc",
        origin: "http://192.168.1.42:4400",
        token: "tok-abc",
        extraIgnored: true,
      },
      {
        peerId: "peer-v2",
        transportKind: "relay-v2",
        connectionUrl: `https://relay.example.com/#v=2&relay=https%3A%2F%2Frelay.example.com&host=${VALID_RELAY_V2_HOST_ID}&key=tok-v2&pin=${VALID_RELAY_V2_PIN}`,
        origin: `relay-v2://${VALID_RELAY_V2_HOST_ID}@relay.example.com`,
        token: "tok-v2",
        relayV2: {
          relayUrl: "https://relay.example.com",
          hostId: VALID_RELAY_V2_HOST_ID,
          pin: VALID_RELAY_V2_PIN,
          trustDomain: "self-hosted",
        },
      },
      {
        peerId: "peer-ssh-custom",
        transportKind: "ssh",
        ssh: {
          host: "gpu.example.com",
          port: 2222,
          user: "ubuntu",
          identityFile: "~/.ssh/id_ed25519",
          authMode: "key",
          remoteDataDir: "/var/lib/codexhost",
        },
      },
      {
        peerId: "peer-ssh-managed",
        transportKind: "ssh",
        ssh: {
          host: "gpu-managed.example.com",
          authMode: "auto",
          keyInstalled: true,
          managedIdentityFile: "/Users/alice/.codexhost/ssh-keys/peer-ssh-managed",
          sshIntroduced: true,
        },
      },
    ];

    for (const payload of payloads) {
      expect(parseRemotePeerEditableResult(payload)).toEqual(
        remotePeerEditableResultSchema.parse(payload),
      );
    }
  });

  it.each([
    ["null", null],
    ["invalid peerId", { peerId: "bad id!", transportKind: "lan" }],
    ["unknown transportKind", { peerId: "p1", transportKind: "carrier" }],
    ["empty token", { peerId: "p1", transportKind: "lan", token: "" }],
    [
      "invalid ssh port",
      { peerId: "p1", transportKind: "ssh", ssh: { host: "h", port: 0, authMode: "auto" } },
    ],
    [
      "invalid relayV2 trustDomain",
      {
        peerId: "p1",
        transportKind: "relay-v2",
        relayV2: {
          relayUrl: "https://ws.chost.dev",
          hostId: VALID_RELAY_V2_HOST_ID,
          trustDomain: "third-party",
        },
      },
    ],
  ])("rejects malformed editable payloads (%s)", (_label, candidate) => {
    expect(remotePeerEditableResultSchema.safeParse(candidate).success).toBe(false);
    expect(() => parseRemotePeerEditableResult(candidate)).toThrow(TypeError);
  });
});
