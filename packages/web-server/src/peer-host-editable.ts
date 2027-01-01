import { randomUUID } from "node:crypto";
import * as c from "@codexhost/shared-contracts";
import type { PeerHostClient } from "./peer-host-client.ts";
import { updatePeerNotificationGrant } from "./peer-host-grants.ts";
import {
  classifyPeerTransport,
  formatSshPeerOrigin,
  isOfficialRelayV2Config,
  isRelayV2PeerRecord,
  isSshPeerRecord,
  type PeerRecord,
} from "./peer-host-store.ts";
import type { SshAskpassBroker } from "./peer-ssh-askpass.ts";
import {
  installSshAuthorizedKey,
  removeSshKeyFiles,
  runSshHandshake,
  validateSshConfig,
  type SshRuntimeOverrides,
  type SshTunnel,
} from "./peer-ssh-tunnel.ts";
import {
  formatRelayV2AccessUrl,
  normalizeRelayV2BaseUrl,
  OFFICIAL_RELAY_V2_WEB_ENTRY_URL,
  toNavigableRelayWebEntryUrl,
} from "./remote-relay-v2/links.ts";
import type { RelayV2DirectoryNode } from "./remote-relay-v2/nodes.ts";
import { RpcError } from "./transport.ts";

export interface BuildEditablePeerOptions {
  readonly officialNodes?: readonly RelayV2DirectoryNode[] | undefined;
  readonly shareOrigins?: readonly c.RemotePeerShareOrigin[] | undefined;
}

function resolveRelayV2WebEntryUrl(
  relayV2: c.RemotePeerRelayV2Config,
  options: BuildEditablePeerOptions,
): string {
  if (isOfficialRelayV2Config(relayV2, options.officialNodes)) {
    return OFFICIAL_RELAY_V2_WEB_ENTRY_URL;
  }
  const normalizedRelay = normalizeRelayV2BaseUrl(relayV2.relayUrl);
  for (const entry of options.shareOrigins ?? []) {
    if (entry.relayV2?.hostId !== relayV2.hostId) continue;
    try {
      return toNavigableRelayWebEntryUrl(entry.origin);
    } catch {
      // Ignore malformed advertised origin and fall back to relay URL.
    }
  }
  return toNavigableRelayWebEntryUrl(normalizedRelay);
}

/** Build the on-demand editable representation of a configured peer, including plaintext credentials. */
export function buildEditablePeerResult(
  record: PeerRecord,
  options: BuildEditablePeerOptions = {},
): c.RemotePeerEditableResult {
  const { peerId, extensionNotifications } = record;
  const metadata = {
    peerId,
    ...(extensionNotifications !== undefined ? { extensionNotifications } : {}),
  };
  if (isSshPeerRecord(record)) {
    if (!record.ssh) {
      throw new RpcError("remote/ssh-invalid-config", "SSH peer is missing SSH configuration");
    }
    const managedIdentityFile = record.sshKeyPath;
    const isManagedKeyActive =
      managedIdentityFile !== undefined && record.ssh.identityFile === managedIdentityFile;
    const customIdentityFile = isManagedKeyActive ? undefined : record.ssh.identityFile;
    return c.remotePeerEditableResultSchema.parse({
      ...metadata,
      transportKind: "ssh",
      ssh: {
        host: record.ssh.host,
        ...(record.ssh.port !== undefined ? { port: record.ssh.port } : {}),
        ...(record.ssh.user !== undefined ? { user: record.ssh.user } : {}),
        ...(customIdentityFile !== undefined ? { identityFile: customIdentityFile } : {}),
        authMode: record.ssh.authMode,
        ...(record.ssh.remoteDataDir !== undefined
          ? { remoteDataDir: record.ssh.remoteDataDir }
          : {}),
        ...(managedIdentityFile !== undefined ? { keyInstalled: true, managedIdentityFile } : {}),
        ...(record.sshIntroduced ? { sshIntroduced: true } : {}),
      },
    });
  }

  if (isRelayV2PeerRecord(record) && record.relayV2) {
    const normalizedRelay = normalizeRelayV2BaseUrl(record.relayV2.relayUrl);
    const webEntryUrl = resolveRelayV2WebEntryUrl(record.relayV2, options);
    const officialNodeUrls = options.officialNodes?.map((node) => node.url);
    const connectionUrl = formatRelayV2AccessUrl({
      webEntryUrl,
      relayUrl: normalizedRelay,
      hostId: record.relayV2.hostId,
      key: record.token,
      pin: record.relayV2.pin,
      ...(officialNodeUrls && officialNodeUrls.length > 0 ? { officialNodeUrls } : {}),
    });
    return c.remotePeerEditableResultSchema.parse({
      ...metadata,
      transportKind: "relay-v2",
      connectionUrl,
      origin: record.origin,
      token: record.token,
      relayV2: record.relayV2,
    });
  }

  const normalizedOrigin = record.origin.replace(/\/+$/u, "");
  const connectionUrl = `${normalizedOrigin}/#token=${encodeURIComponent(record.token)}`;
  const { transportKind } = classifyPeerTransport(record.origin);
  return c.remotePeerEditableResultSchema.parse({
    ...metadata,
    transportKind,
    connectionUrl,
    origin: normalizedOrigin,
    token: record.token,
  });
}

/** Look up a peer by ID and build its on-demand editable representation. */
export function getEditablePeer(
  target: Pick<PeerHostClient, "record" | "manifest"> | undefined,
  officialNodes: readonly RelayV2DirectoryNode[] | undefined,
): c.RemotePeerEditableResult {
  if (!target) throw new RpcError("remote/not-found", "Remote peer not found");
  return buildEditablePeerResult(target.record, {
    officialNodes,
    shareOrigins: target.manifest?.shareOrigins,
  });
}

function sameSshConfig(a: c.RemotePeerSshConfig, b: c.RemotePeerSshConfig): boolean {
  return (
    a.host === b.host &&
    a.port === b.port &&
    (a.user ?? undefined) === (b.user ?? undefined) &&
    (a.identityFile ?? undefined) === (b.identityFile ?? undefined) &&
    a.authMode === b.authMode &&
    (a.remoteDataDir ?? undefined) === (b.remoteDataDir ?? undefined)
  );
}

export interface ResolvedSshPeerUpdate {
  readonly sshConfig: c.RemotePeerSshConfig;
  readonly origin: string;
  readonly keepManagedKey: boolean;
  readonly hasPassword: boolean;
  readonly wantsInstallKey: boolean;
  readonly hasConnectionChange: boolean;
}

/** Merge an existing SSH peer configuration with an incremental `remote-peers/update` payload. */
export function resolveSshPeerUpdate(
  old: PeerRecord,
  params: c.RemotePeerUpdateParams,
): ResolvedSshPeerUpdate {
  if (params.connectionUrl || params.origin || params.token) {
    throw new RpcError(
      "remote/ssh-invalid-config",
      "Cannot modify HTTP origin or token on an SSH peer",
    );
  }
  if (!old.ssh) {
    throw new RpcError("remote/ssh-invalid-config", "SSH peer is missing SSH configuration");
  }

  const patch = params.ssh;
  const hadManagedKey = old.sshKeyPath !== undefined && old.ssh.identityFile === old.sshKeyPath;
  const hasPassword = params.password !== undefined && params.password.length > 0;
  const wantsInstallKey = params.installAuthorizedKey === true;

  const host = patch?.host ?? old.ssh.host;
  const port =
    patch?.port === null ? undefined : patch?.port !== undefined ? patch.port : old.ssh.port;
  const user =
    patch?.user === null || patch?.user === ""
      ? undefined
      : patch?.user !== undefined
        ? patch.user
        : old.ssh.user;
  const remoteDataDir =
    patch?.remoteDataDir === null || patch?.remoteDataDir === ""
      ? undefined
      : patch?.remoteDataDir !== undefined
        ? patch.remoteDataDir
        : old.ssh.remoteDataDir;

  let identityFile: string | undefined;
  let keepManagedKey: boolean;
  if (patch?.identityFile === null || patch?.identityFile === "") {
    identityFile = undefined;
    keepManagedKey = false;
  } else if (patch?.identityFile !== undefined) {
    identityFile = patch.identityFile;
    keepManagedKey = old.sshKeyPath !== undefined && patch.identityFile === old.sshKeyPath;
  } else if (hasPassword || wantsInstallKey) {
    identityFile = undefined;
    keepManagedKey = false;
  } else {
    identityFile = old.ssh.identityFile;
    keepManagedKey = hadManagedKey;
  }

  let authMode: c.RemotePeerSshAuthMode;
  if (patch?.authMode !== undefined) {
    authMode = patch.authMode;
  } else if (hasPassword) {
    authMode = "password";
  } else if (identityFile !== undefined && !keepManagedKey) {
    authMode = "key";
  } else if (old.ssh.authMode === "key" && identityFile === undefined) {
    authMode = "auto";
  } else {
    authMode = old.ssh.authMode;
  }

  const sshConfig = validateSshConfig({
    host,
    authMode,
    ...(port !== undefined ? { port } : {}),
    ...(user !== undefined ? { user } : {}),
    ...(identityFile !== undefined ? { identityFile } : {}),
    ...(remoteDataDir !== undefined ? { remoteDataDir } : {}),
  });

  const configChanged =
    !sameSshConfig(old.ssh, sshConfig) || (old.sshKeyPath !== undefined && !keepManagedKey);
  const hasConnectionChange = hasPassword || wantsInstallKey || configChanged;

  return {
    sshConfig,
    origin: formatSshPeerOrigin(sshConfig),
    keepManagedKey,
    hasPassword,
    wantsInstallKey,
    hasConnectionChange,
  };
}

export interface ExecuteSshPeerUpdateDeps {
  readonly client: PeerHostClient;
  readonly params: c.RemotePeerUpdateParams;
  readonly signal: AbortSignal | undefined;
  readonly localNodeId: string | undefined;
  readonly keysDir: string;
  readonly askpass: SshAskpassBroker;
  readonly sshRuntime:
    | (SshRuntimeOverrides & {
        handshakeImpl?: typeof runSshHandshake;
        installKeyImpl?: typeof installSshAuthorizedKey;
      })
    | undefined;
  readonly peerNodeId: (client: PeerHostClient) => string | undefined;
  readonly isCurrentClient: (peerId: string, expected: PeerHostClient) => boolean;
  readonly assertUniquePeer: (
    origin: string,
    peerId?: string,
    nodeId?: string,
    relayV2?: c.RemotePeerRelayV2Config,
  ) => void;
  readonly createTunnel: (record: PeerRecord) => SshTunnel;
  readonly createClient: (record: PeerRecord, tunnel: SshTunnel) => PeerHostClient;
  readonly saveRecord: (peerId: string, record: PeerRecord) => void;
  readonly applyLocalRename?: (
    record: PeerRecord,
    previousName: string,
    nextName: string | undefined,
    manifest: c.RemotePeerManifest | undefined,
  ) => void;
  readonly install: (
    record: PeerRecord,
    client?: PeerHostClient,
    tunnel?: SshTunnel,
  ) => PeerHostClient;
  readonly bumpAndCancelReconnect: (peerId: string) => void;
  readonly clearUpgrade: (peerId: string) => void;
  readonly emitMetadataChanged: (hostId: string) => void;
  readonly changed: (hostId: string) => void;
  readonly summarize: (client: PeerHostClient) => c.RemotePeerSummary;
}

/**
 * Update an SSH peer in place, preserving `peerId`/`hostId`.
 * Lightweight metadata-only edits avoid reconnecting; connection edits verify the candidate
 * tunnel + probe before atomically switching and roll back cleanly on any failure.
 */
export async function executeSshPeerUpdate(
  deps: ExecuteSshPeerUpdateDeps,
): Promise<{ peer: c.RemotePeerSummary }> {
  const { client, params } = deps;
  const peerId = params.peerId;
  const old = client.record;
  const resolved = resolveSshPeerUpdate(old, params);
  const nextEnabled = params.enabled ?? old.enabled;
  const nextColor = params.color === undefined ? old.color : (params.color ?? undefined);
  const nextName = params.name ?? old.name;

  if (!resolved.hasConnectionChange) {
    const record: PeerRecord = {
      ...old,
      enabled: nextEnabled,
      name: nextName,
      updatedAt: new Date().toISOString(),
    };
    updatePeerNotificationGrant(
      old,
      record,
      deps.peerNodeId(client),
      params.extensionNotifications,
    );
    if (nextEnabled === false) deps.clearUpgrade(peerId);
    deps.bumpAndCancelReconnect(peerId);
    deps.applyLocalRename?.(record, old.name, params.name, client.manifest);
    if (nextColor !== undefined) {
      record.color = nextColor;
    } else {
      delete record.color;
    }
    deps.saveRecord(peerId, record);
    if (record.enabled === old.enabled) {
      client.record = record;
      deps.emitMetadataChanged(client.hostId);
      deps.changed(client.hostId);
      return { peer: deps.summarize(client) };
    }
    const next = deps.install(record);
    deps.changed(next.hostId);
    return { peer: deps.summarize(next) };
  }

  deps.assertUniquePeer(resolved.origin, peerId);

  if (!nextEnabled) {
    if (resolved.wantsInstallKey || resolved.hasPassword) {
      throw new RpcError(
        "remote/ssh-invalid-config",
        "Enable this SSH peer to update password authentication or install an authorized key",
      );
    }
    if (!deps.isCurrentClient(peerId, client) || client.record !== old) {
      throw new RpcError("remote/offline", "Remote peer changed during SSH update");
    }
    deps.clearUpgrade(peerId);
    deps.bumpAndCancelReconnect(peerId);
    const record: PeerRecord = {
      ...old,
      name: nextName,
      origin: resolved.origin,
      enabled: false,
      transportKind: "ssh",
      ssh: resolved.sshConfig,
      nodeId: resolved.origin === old.origin ? deps.peerNodeId(client) : undefined,
      updatedAt: new Date().toISOString(),
    };
    deps.applyLocalRename?.(record, old.name, params.name, client.manifest);
    if (nextColor !== undefined) record.color = nextColor;
    else delete record.color;
    if (resolved.keepManagedKey && old.sshKeyPath !== undefined) {
      record.sshKeyPath = old.sshKeyPath;
    } else {
      delete record.sshKeyPath;
    }
    delete record.sshIntroduced;

    updatePeerNotificationGrant(old, record, undefined, params.extensionNotifications);
    deps.assertUniquePeer(record.origin, peerId, record.nodeId);
    deps.saveRecord(peerId, record);
    const next = deps.install(record);
    if (old.sshKeyPath && old.sshKeyPath !== record.sshKeyPath) {
      removeSshKeyFiles(old.sshKeyPath);
    }
    deps.changed(next.hostId);
    return { peer: deps.summarize(next) };
  }

  let passwordBuf: Buffer | undefined =
    params.password !== undefined && params.password.length > 0
      ? Buffer.from(params.password, "utf8")
      : undefined;
  const updatePasswordBuf = (next: Buffer) => {
    passwordBuf?.fill(0);
    passwordBuf = next;
  };

  let newSshKeyPath: string | undefined;
  let candidateTunnel: SshTunnel | undefined;
  let candidateClient: PeerHostClient | undefined;
  let committed = false;

  try {
    const handshakeFn = deps.sshRuntime?.handshakeImpl ?? runSshHandshake;
    const outcome = await handshakeFn(resolved.sshConfig, {
      ...deps.sshRuntime,
      askpass: deps.askpass,
      interactive: true,
      password: passwordBuf?.toString("utf8"),
      onPasswordResolved: updatePasswordBuf,
      sessionId: params.sessionId,
      peerId,
      signal: deps.signal,
    });
    if (!outcome.ok) {
      throw new RpcError(outcome.errorCode, outcome.error, {
        codexhostInstalled: outcome.codexhostInstalled,
      });
    }
    deps.signal?.throwIfAborted();
    if (deps.localNodeId !== undefined && outcome.handshake.nodeId === deps.localNodeId) {
      throw new RpcError("remote/self-pair", "Cannot pair this server with itself");
    }
    deps.assertUniquePeer(resolved.origin, peerId, outcome.handshake.nodeId);

    let effectiveSshConfig = resolved.sshConfig;
    let effectiveSshKeyPath = resolved.keepManagedKey ? old.sshKeyPath : undefined;
    if (resolved.wantsInstallKey) {
      const installKeyFn = deps.sshRuntime?.installKeyImpl ?? installSshAuthorizedKey;
      const installedKey = await installKeyFn(resolved.sshConfig, {
        ...deps.sshRuntime,
        peerId,
        keyId: randomUUID(),
        keysDir: deps.keysDir,
        askpass: deps.askpass,
        password: passwordBuf?.toString("utf8"),
        sessionId: params.sessionId,
        signal: deps.signal,
      });
      deps.signal?.throwIfAborted();
      newSshKeyPath = installedKey.keyPath;
      effectiveSshKeyPath = newSshKeyPath;
      effectiveSshConfig = {
        ...resolved.sshConfig,
        identityFile: newSshKeyPath,
        authMode: resolved.sshConfig.authMode === "password" ? "auto" : resolved.sshConfig.authMode,
      };
    }

    const record: PeerRecord = {
      ...old,
      name: nextName,
      origin: resolved.origin,
      token: outcome.handshake.token,
      enabled: true,
      transportKind: "ssh",
      ssh: effectiveSshConfig,
      nodeId:
        outcome.handshake.nodeId ??
        (resolved.origin === old.origin ? deps.peerNodeId(client) : undefined),
      updatedAt: new Date().toISOString(),
    };
    if (nextColor !== undefined) record.color = nextColor;
    else delete record.color;
    if (effectiveSshKeyPath !== undefined) record.sshKeyPath = effectiveSshKeyPath;
    else delete record.sshKeyPath;
    delete record.sshIntroduced;

    candidateTunnel = deps.createTunnel(record);
    const useInstalledKey = newSshKeyPath !== undefined;
    await candidateTunnel.open({
      remotePort: outcome.handshake.port,
      interactive: !useInstalledKey,
      password: useInstalledKey ? undefined : passwordBuf?.toString("utf8"),
      sessionId: params.sessionId,
      signal: deps.signal,
    });

    candidateClient = deps.createClient(record, candidateTunnel);
    await candidateClient.probe(deps.signal);
    deps.signal?.throwIfAborted();
    record.nodeId = candidateClient.manifest?.nodeId ?? record.nodeId;
    updatePeerNotificationGrant(
      old,
      record,
      candidateClient.manifest?.nodeId,
      params.extensionNotifications,
    );
    deps.applyLocalRename?.(
      record,
      old.name,
      params.name,
      candidateClient.manifest ?? client.manifest,
    );

    if (!deps.isCurrentClient(peerId, client) || client.record !== old) {
      throw new RpcError("remote/offline", "Remote peer changed during SSH update");
    }
    deps.assertUniquePeer(record.origin, peerId, record.nodeId, record.relayV2);
    deps.saveRecord(peerId, record);

    const installed = deps.install(record, candidateClient, candidateTunnel);
    candidateClient = undefined;
    candidateTunnel = undefined;
    committed = true;

    if (record.origin !== old.origin) {
      deps.clearUpgrade(peerId);
    }
    if (old.sshKeyPath && old.sshKeyPath !== record.sshKeyPath) {
      removeSshKeyFiles(old.sshKeyPath);
    }
    deps.changed(installed.hostId);
    return { peer: deps.summarize(installed) };
  } finally {
    if (!committed) {
      candidateClient?.close();
      candidateTunnel?.close();
      if (newSshKeyPath && newSshKeyPath !== old.sshKeyPath) {
        removeSshKeyFiles(newSshKeyPath);
      }
    }
    passwordBuf?.fill(0);
    passwordBuf = undefined;
  }
}
