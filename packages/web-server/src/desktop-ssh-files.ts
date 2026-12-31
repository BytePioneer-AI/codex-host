import { desktopSshConnection } from "@codexhost/desktop-control";
import { remotePeerManifestSchema } from "@codexhost/shared-contracts";
import { peerFetch } from "./peer-host-client.ts";
import type { PeerRecord } from "./peer-host-store.ts";
import { SshAskpassBroker } from "./peer-ssh-askpass.ts";
import { SshTunnel, type SshHandshakePayload } from "./peer-ssh-tunnel.ts";
import type { PeerWorkspaceFileEndpoint } from "./remote-peer-workspace-files.ts";
import type { RemoteWorkspaceHost } from "./remote-workspaces.ts";
import { RpcError, type EventHub } from "./transport.ts";

export function isDesktopSshHost(hostId: string): boolean {
  return /^remote-ssh(?:-discovered|-codex-managed)?:.+$/u.test(hostId);
}

export type SshFileEndpoint = PeerWorkspaceFileEndpoint & { dataDir: string };

interface Connection {
  epoch: string;
  life: AbortController;
  endpoint: Promise<SshFileEndpoint>;
}

/** File-only transport. No catalog subscription, persistent Peer registration or background reconnect. */
export class DesktopSshFiles {
  private readonly connections = new Map<string, Connection>();
  private readonly askpass: SshAskpassBroker;
  private readonly retryAfter = new Map<string, number>();

  constructor(
    events: EventHub,
    private readonly localNodeId: string,
  ) {
    this.askpass = new SshAskpassBroker(events);
  }

  retain(hosts: ReadonlyMap<string, RemoteWorkspaceHost>): void {
    for (const [id, connection] of this.connections) {
      const host = hosts.get(id);
      if (!host?.online || host.epoch !== connection.epoch) connection.life.abort();
    }
    for (const id of this.retryAfter.keys()) {
      if (!hosts.get(id)?.online) this.retryAfter.delete(id);
    }
  }

  close(): void {
    for (const connection of this.connections.values()) connection.life.abort();
    this.retryAfter.clear();
    this.askpass.close();
  }

  async connect(hostId: string, epoch: string): Promise<SshFileEndpoint> {
    const active = this.connections.get(hostId);
    if (active?.epoch === epoch) return active.endpoint;
    active?.life.abort();
    if ((this.retryAfter.get(hostId) ?? 0) > Date.now())
      throw new RpcError("remote/offline", "SSH file service is unavailable. Try again shortly.");

    const life = new AbortController();
    life.signal.addEventListener("abort", () => this.connections.delete(hostId), { once: true });
    const endpoint = this.open(hostId, life).catch((error: unknown) => {
      if (!life.signal.aborted) {
        this.retryAfter.set(hostId, Date.now() + 15_000);
        life.abort();
      }
      if (error instanceof RpcError && error.code === "remote/auth-error") {
        throw error;
      }
      throw new RpcError(
        "remote/offline",
        "Could not connect to the remote codexhost file service over SSH.",
      );
    });
    this.connections.set(hostId, { epoch, life, endpoint });
    return endpoint;
  }

  private async open(hostId: string, life: AbortController): Promise<SshFileEndpoint> {
    const target = await desktopSshConnection(hostId);
    life.signal.throwIfAborted();
    if (!target) throw new Error("Unknown Desktop SSH target");
    // Discovered aliases inherit the user's SSH config, including ProxyJump and identity selection.
    const config = {
      host: target.sshAlias ?? target.sshHost,
      authMode: "auto" as const,
      ...(!target.sshAlias && target.sshPort ? { port: target.sshPort } : {}),
      ...(!target.sshAlias && target.identity ? { identityFile: target.identity } : {}),
    };
    let handshake: SshHandshakePayload | undefined;
    const tunnel = new SshTunnel({
      peerId: hostId,
      config,
      askpass: this.askpass,
      onHandshake: (value) => {
        handshake = value;
      },
      onDisconnect: () => life.abort(),
    });
    life.signal.addEventListener("abort", () => tunnel.close(), { once: true });
    const port = await tunnel.ensureConnected(life.signal);
    if (!handshake?.nodeId || handshake.nodeId === this.localNodeId || !handshake.dataDir)
      throw new Error("Invalid SSH file host");
    const now = new Date().toISOString();
    const record: PeerRecord = {
      peerId: hostId,
      name: target.displayName,
      enabled: true,
      transportKind: "ssh",
      origin: `ssh://${config.host}`,
      ssh: config,
      token: handshake.token,
      nodeId: handshake.nodeId,
      createdAt: now,
      updatedAt: now,
    };
    const outboundFetchOptions = () => ({ managedLoopbackPort: () => tunnel.livePort() });
    const response = await peerFetch(record, "/api/peer/v1/manifest", {
      ...outboundFetchOptions(),
      signal: life.signal,
    });
    if (!response.ok) throw new Error("SSH file service rejected the connection");
    const manifest = remotePeerManifestSchema.parse(await response.json());
    life.signal.throwIfAborted();
    if (manifest.nodeId !== handshake.nodeId) throw new Error("SSH file host changed");
    this.retryAfter.delete(hostId);
    return {
      record,
      manifest,
      outboundFetchOptions,
      dataDir: handshake.dataDir,
      httpOrigin: () => {
        life.signal.throwIfAborted();
        return `http://127.0.0.1:${port}`;
      },
      get state() {
        return tunnel.livePort() === port ? "connected" : "offline";
      },
    };
  }
}
