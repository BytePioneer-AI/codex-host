/** Configuration option interfaces for `PeerHostManager`. */
import type * as c from "@codexhost/shared-contracts";
import type { WebAccountServices } from "./account-rpc.ts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { LocalComputerNameStore } from "./local-computer-name.ts";
import type { PeerDnsLookup } from "./peer-host-store.ts";
import type { PeerLatestReleaseCache } from "./peer-latest-release.ts";
import type { ResolvePeerSelfShare } from "./peer-pairing.ts";
import type { ReadSshConfigOptions } from "./peer-ssh-config.ts";
import type {
  installRemoteCodexhost,
  installSshAuthorizedKey,
  runSshHandshake,
  SshRuntimeOverrides,
  upgradeRemoteCodexhost,
} from "./peer-ssh-tunnel.ts";
import type { PeerThreadProjector } from "./peer-thread-source.ts";
import type { RelayV2DirectoryNode } from "./remote-relay-v2/nodes.ts";

export interface PeerHostManagerOptions {
  /** Allow loopback peer origins (used for local integration tests / explicit dev opt-in). */
  allowLoopback?: boolean;
  /** Persistent stable nodeId identifying this web-server instance across restarts. */
  localNodeId?: string;
  /** Override NDJSON event stream idle timeout in milliseconds. */
  streamIdleTimeoutMs?: number;
  /** Override periodic background manifest refresh interval in milliseconds. */
  manifestRefreshIntervalMs?: number;
  /** Override reconnect grace window before marking a previously connected peer offline. */
  reconnectGraceMs?: number;
  /** Optional placeholder attachment/image projector for Peer thread views. */
  projector?: (threadId: string) => PeerThreadProjector;
  resolveSelfShare?: ResolvePeerSelfShare;
  /** Optional DNS resolver override for peer probe host validation (used in tests). */
  dnsLookup?: PeerDnsLookup;
  /** Optional path to native `codexhost` launcher for `internal ssh-askpass`. */
  launcherPath?: string;
  /** Optional override for `~/.ssh/config` host discovery (used in tests). */
  sshConfigOptions?: ReadSshConfigOptions;
  /** Optional SSH runtime overrides for hermetic tests. */
  sshRuntime?: SshRuntimeOverrides & {
    handshakeImpl?: typeof runSshHandshake;
    installKeyImpl?: typeof installSshAuthorizedKey;
    installRemoteImpl?: typeof installRemoteCodexhost;
    upgradeRemoteImpl?: typeof upgradeRemoteCodexhost;
    allocatePortImpl?: () => Promise<number>;
    waitForReadyImpl?: (port: number, signal: AbortSignal) => Promise<boolean>;
    promptTimeoutMs?: number;
  };
  /** Optional hook attaching to each enabled Peer's realtime channel; returns a cleanup callback. */
  onPeerRealtime?: (hostId: string, realtime: NonNullable<ChHostClient["realtime"]>) => () => void;
  relayPoll?: { intervalMs: number; timeoutMs: number };
  /** Optional cached latest stable release resolver shared across all configured peers. */
  latestRelease?: PeerLatestReleaseCache;
  /** Optional local server version exposed alongside `remote-peers/list`. */
  localVersion?: string;
  /** Override upgrade progress polling timings (used in tests). */
  upgradePoll?: { intervalMs?: number; timeoutMs?: number; terminalClearMs?: number };
  /** Optional official Relay v2 node directory fetcher override (used in tests). */
  fetchRelayV2Nodes?: (
    webEntryUrl: string,
  ) => Promise<{ ok: boolean; nodes: readonly RelayV2DirectoryNode[] }>;
}

export interface PeerHostRegisterOptions {
  accountServices?: () => Pick<WebAccountServices, "accountClient" | "devicePairing">;
  localHostname?: string;
  localNameStore?: LocalComputerNameStore;
  localDelegationAvailable?: () => boolean;
  localHarnesses?: () => Promise<c.DelegationHostHarnessOption[]>;
  onPeerReconnect?:
    ((info: { readonly peerId: string; readonly nodeId: string }) => void) | undefined;
}
