/**
 * Host-agnostic adapter contract for the unified Connect Devices surface.
 *
 * Keeps Web (`POST api/codexhost/*` + same-origin auth/notifications) and Codex Desktop
 * (allowlisted local Host RPC forwarding + background Web startup) cleanly separated while
 * rendering the exact same `ConnectDevicesSection` React tree.
 */
import { createContext, createElement, useContext, type ReactNode } from "react";
import { REMOTE_PEERS_METHODS } from "@codexhost/shared-contracts/remote-peers";
import {
  remotePeerEnableRelayResultSchema,
  remotePeerPairingReportSchema,
  remotePeerRemoveResultSchema,
  remotePeerSetLocalNameResultSchema,
  remotePeerTestResultSchema,
  remotePeerUpgradeResultSchema,
  webAccessStateSchema,
  webActiveRoutesSchema,
  webAutostartStateSchema,
  webRelaySelfUpdateResultSchema,
  webRelayStateSchema,
  webRelayV2NodeSchema,
  webServeResultSchema,
  type RelayMigrateToV2Params,
  type RelayMigrateToV2Result,
  type RemotePeerAddParams,
  type RemotePeerEnableRelayParams,
  type RemotePeerEnableRelayResult,
  type RemotePeerPairingReport,
  type RemotePeerRemoveResult,
  type RemotePeerSetLocalNameResult,
  type RemotePeerSyncLinksParams,
  type RemotePeerSyncMeshParams,
  type RemotePeerTestParams,
  type RemotePeerTestResult,
  type RemotePeerUpdateParams,
  type RemotePeerUpgradeParams,
  type RemotePeerUpgradeResult,
  type WebAccessRouteKind,
  type WebAccessState,
  type WebAutostartState,
  type WebConnectDevicesAllowedMethod,
  type WebConnectDevicesRequestResult,
  type WebRelaySelfUpdateResult,
  type WebRelayState,
  type WebRelayV2Node,
  type WebServeResult,
} from "@codexhost/shared-contracts";
import { accessTokenApi, ApiError, copyText, readWebAccessAuth, remotePeersApi } from "./api.ts";
import { runWithTokenRenewal, signOut } from "./auth-watch.ts";
import { resubmitNotifications } from "./notifications.ts";
import { compactRelaySettings, type WebRelaySetSettings } from "./relay-v2-link.ts";
import {
  parseRemotePeerEditableResult,
  parseRemotePeerListResultWithSsh,
  parseRemotePeerSummaryWithSsh,
  parseSshInstallResult,
  parseSshListConfigHostsResult,
  parseSshTestResult,
  REMOTE_PEER_SSH_METHODS,
  type RemotePeerEditableResult,
  type RemotePeerListResultWithSsh,
  type RemotePeerSshConnectParams,
  type RemotePeerSshInstallResult,
  type RemotePeerSshListConfigHostsResult,
  type RemotePeerSshTestResult,
  type RemotePeerSummaryWithSsh,
} from "./ssh-peer-contracts.ts";

export class WebNotRunningError extends Error {
  readonly code = "web/not-running";

  constructor(readonly reason?: string) {
    super("Background Web service is not running");
    this.name = "WebNotRunningError";
  }
}

export interface DesktopConnectDevicesBridge {
  request(
    method: WebConnectDevicesAllowedMethod,
    args?: Record<string, unknown>,
  ): Promise<WebConnectDevicesRequestResult>;
  startWebService?(): Promise<void>;
  openInBrowser?(): Promise<void>;
  copyText?(text: string): Promise<void>;
}

export interface ConnectDevicesAccessTokenApi {
  get(): Promise<WebAccessState>;
  activeRoutes(signal: AbortSignal): Promise<WebAccessRouteKind[]>;
  regenerate(): Promise<WebAccessState>;
  setProjectSharing(enabled: boolean): Promise<void>;
  setProjectLinkRoute(route: WebAccessRouteKind | null): Promise<void>;
  projectLink(workspaceId: string, id: string): Promise<{ url: string }>;
  revokeProjectLink(id: string): Promise<void>;
  lan(enabled: boolean): Promise<{ changed: boolean; restarting?: boolean }>;
  autostart(enabled: boolean): Promise<WebAutostartState>;
  serve(enabled: boolean): Promise<WebServeResult>;
  relay(enabled: boolean, settings?: WebRelaySetSettings): Promise<WebRelayState>;
  probeRelayNodes?(options?: { force?: boolean }): Promise<WebRelayV2Node[]>;
  updateSelfHostedRelay?(): Promise<WebRelaySelfUpdateResult>;
  migrateToV2?(params?: RelayMigrateToV2Params): Promise<RelayMigrateToV2Result>;
}

export interface ConnectDevicesRemotePeersApi {
  list(options?: { refreshLatest?: boolean }): Promise<RemotePeerListResultWithSsh>;
  getEditable(peerId: string): Promise<RemotePeerEditableResult>;
  setLocalName(name: string | null): Promise<RemotePeerSetLocalNameResult>;
  upgrade(input: RemotePeerUpgradeParams): Promise<RemotePeerUpgradeResult>;
  add(input: RemotePeerAddParams): Promise<{
    peer: RemotePeerSummaryWithSsh;
    pairing?: RemotePeerPairingReport;
  }>;
  update(input: RemotePeerUpdateParams): Promise<{ peer: RemotePeerSummaryWithSsh }>;
  remove(peerId: string): Promise<RemotePeerRemoveResult>;
  reconnect(peerId: string): Promise<{ peer: RemotePeerSummaryWithSsh }>;
  test(input: RemotePeerTestParams): Promise<RemotePeerTestResult>;
  syncMesh(input: RemotePeerSyncMeshParams): Promise<RemotePeerPairingReport>;
  syncLinks(input: RemotePeerSyncLinksParams): Promise<RemotePeerPairingReport>;
  enableRelay(input: RemotePeerEnableRelayParams): Promise<RemotePeerEnableRelayResult>;
  listSshConfigHosts(): Promise<RemotePeerSshListConfigHostsResult>;
  testSsh(input: RemotePeerSshConnectParams): Promise<RemotePeerSshTestResult>;
  addSsh(input: RemotePeerSshConnectParams): Promise<{ peer: RemotePeerSummaryWithSsh }>;
  installSsh(input: RemotePeerSshConnectParams): Promise<RemotePeerSshInstallResult>;
}

export interface ConnectDevicesHostAdapter {
  readonly host: "web" | "desktop";
  readonly accessToken: ConnectDevicesAccessTokenApi;
  readonly remotePeers: ConnectDevicesRemotePeersApi;
  readAuthStatus(signal: AbortSignal): Promise<{ authenticated: boolean; local: boolean }>;
  runTokenRenewal(operation: () => Promise<void>): Promise<void>;
  signOut?(): Promise<void>;
  copyText(text: string): Promise<void>;
  isWebNotRunningError(error: unknown): boolean;
  isTransientRestartError(error: unknown): boolean;
  startWebService?(): Promise<void>;
  openInBrowser?(): Promise<void>;
  readonly canAddRemoteWorkspace: boolean;
}

export const webConnectDevicesHostAdapter: ConnectDevicesHostAdapter = {
  host: "web",
  accessToken: accessTokenApi,
  remotePeers: remotePeersApi,
  readAuthStatus: readWebAccessAuth,
  runTokenRenewal: async (operation) => {
    await runWithTokenRenewal(async () => {
      await operation();
      resubmitNotifications();
    });
  },
  signOut,
  copyText,
  isWebNotRunningError: () => false,
  isTransientRestartError: (error) => error instanceof TypeError,
  canAddRemoteWorkspace: true,
};

function parseRemotePeerResult(value: unknown): { peer: RemotePeerSummaryWithSsh } {
  const candidate =
    value !== null && typeof value === "object" && "peer" in value
      ? (value as { peer: unknown }).peer
      : value;
  return { peer: parseRemotePeerSummaryWithSsh(candidate) };
}

function parseRemotePeerAddResult(value: unknown): {
  peer: RemotePeerSummaryWithSsh;
  pairing?: RemotePeerPairingReport;
} {
  const { peer } = parseRemotePeerResult(value);
  const rawPairing =
    value !== null && typeof value === "object" && "pairing" in value
      ? (value as { pairing?: unknown }).pairing
      : undefined;
  return rawPairing === undefined
    ? { peer }
    : { peer, pairing: remotePeerPairingReportSchema.parse(rawPairing) };
}

function isWebNotRunningCause(error: unknown): boolean {
  return (
    error instanceof WebNotRunningError ||
    (error instanceof Error &&
      (error.name === "WebNotRunningError" ||
        (error as { code?: unknown }).code === "web/not-running"))
  );
}

export function createDesktopConnectDevicesHostAdapter(
  bridge: DesktopConnectDevicesBridge,
): ConnectDevicesHostAdapter {
  const call = async <T>(
    method: WebConnectDevicesAllowedMethod,
    args: Record<string, unknown> = {},
  ): Promise<T> => {
    const response = await bridge.request(method, args);
    if (response.status === "webNotRunning") {
      throw new WebNotRunningError(response.reason);
    }
    if (response.status === "rpcError") {
      throw new ApiError(
        response.error.message,
        response.error.code ?? "web/error",
        response.error.details,
      );
    }
    return response.value as T;
  };

  return {
    host: "desktop",
    accessToken: {
      projectLink: (workspaceId, id) =>
        call<{ url: string }>("codexhost/projectLink", { workspaceId, id }),
      revokeProjectLink: async (id) => {
        await call("codexhost/projectLinkRevoke", { id });
      },
      setProjectLinkRoute: async (route) => {
        await call("codexhost/projectSharingSet", { route });
      },
      setProjectSharing: async (enabled) => {
        await call("codexhost/projectSharingSet", { enabled });
      },
      get: async () =>
        webAccessStateSchema.parse(
          await call("codexhost/accessTokenGet", { includeProjectLinkRoute: true }),
        ),
      activeRoutes: async (signal) => {
        signal.throwIfAborted();
        const aborted = Promise.withResolvers<never>();
        const onAbort = () => aborted.reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          const result = await Promise.race([aborted.promise, call("codexhost/accessRoutesGet")]);
          signal.throwIfAborted();
          return webActiveRoutesSchema.parse(result);
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
      },
      regenerate: async () =>
        webAccessStateSchema.parse(
          await call("codexhost/accessTokenRegenerate", { includeProjectLinkRoute: true }),
        ),
      lan: (enabled: boolean) =>
        call<{ changed: boolean; restarting?: boolean }>("codexhost/lanSet", { enabled }),
      autostart: async (enabled: boolean) =>
        webAutostartStateSchema.parse(await call("codexhost/autostartSet", { enabled })),
      serve: async (enabled: boolean) =>
        webServeResultSchema.parse(await call("codexhost/tailscaleServeSet", { enabled })),
      relay: async (enabled, settings) =>
        webRelayStateSchema.parse(
          await call("codexhost/relaySet", { enabled, ...compactRelaySettings(settings) }),
        ),
      probeRelayNodes: async (options?: { force?: boolean }) => {
        const raw = await call<unknown>(
          "codexhost/relayProbeV2Nodes",
          options?.force ? { force: true } : {},
        );
        return Array.isArray(raw) ? raw.map((item) => webRelayV2NodeSchema.parse(item)) : [];
      },
      updateSelfHostedRelay: async () =>
        webRelaySelfUpdateResultSchema.parse(await call("codexhost/relayUpdateSelfHosted", {})),
    },
    remotePeers: {
      list: async (options) =>
        parseRemotePeerListResultWithSsh(
          await call(
            REMOTE_PEERS_METHODS.list,
            options?.refreshLatest ? { refreshLatest: true } : {},
          ),
        ),
      getEditable: async (peerId) =>
        parseRemotePeerEditableResult(await call(REMOTE_PEERS_METHODS.getEditable, { peerId })),
      setLocalName: async (name) =>
        remotePeerSetLocalNameResultSchema.parse(
          await call(REMOTE_PEERS_METHODS.setLocalName, { name }),
        ),
      upgrade: async (input) =>
        remotePeerUpgradeResultSchema.parse(
          await call(REMOTE_PEERS_METHODS.upgrade, input as unknown as Record<string, unknown>),
        ),
      add: async (input) =>
        parseRemotePeerAddResult(
          await call(REMOTE_PEERS_METHODS.add, input as unknown as Record<string, unknown>),
        ),
      update: async (input) =>
        parseRemotePeerResult(
          await call(REMOTE_PEERS_METHODS.update, input as unknown as Record<string, unknown>),
        ),
      remove: async (peerId) =>
        remotePeerRemoveResultSchema.parse(await call(REMOTE_PEERS_METHODS.remove, { peerId })),
      reconnect: async (peerId) =>
        parseRemotePeerResult(await call(REMOTE_PEERS_METHODS.reconnect, { peerId })),
      test: async (input) =>
        remotePeerTestResultSchema.parse(
          await call(REMOTE_PEERS_METHODS.test, input as unknown as Record<string, unknown>),
        ),
      syncMesh: async (input) =>
        remotePeerPairingReportSchema.parse(
          await call(REMOTE_PEERS_METHODS.syncMesh, input as unknown as Record<string, unknown>),
        ),
      syncLinks: async (input) =>
        remotePeerPairingReportSchema.parse(
          await call(REMOTE_PEERS_METHODS.syncLinks, input as unknown as Record<string, unknown>),
        ),
      enableRelay: async (input) =>
        remotePeerEnableRelayResultSchema.parse(
          await call(REMOTE_PEERS_METHODS.enableRelay, input as unknown as Record<string, unknown>),
        ),
      listSshConfigHosts: async () =>
        parseSshListConfigHostsResult(await call(REMOTE_PEER_SSH_METHODS.listConfigHosts, {})),
      testSsh: async (input) =>
        parseSshTestResult(
          await call(REMOTE_PEER_SSH_METHODS.test, input as unknown as Record<string, unknown>),
        ),
      addSsh: async (input) =>
        parseRemotePeerResult(
          await call(REMOTE_PEER_SSH_METHODS.add, input as unknown as Record<string, unknown>),
        ),
      installSsh: async (input) =>
        parseSshInstallResult(
          await call(REMOTE_PEER_SSH_METHODS.install, input as unknown as Record<string, unknown>),
        ),
    },
    readAuthStatus: async () => ({ authenticated: true, local: true }),
    runTokenRenewal: async (operation) => {
      await operation();
    },
    copyText: (text) => (bridge.copyText ? bridge.copyText(text) : copyText(text)),
    isWebNotRunningError: isWebNotRunningCause,
    isTransientRestartError: (error) => error instanceof TypeError || isWebNotRunningCause(error),
    ...(bridge.startWebService ? { startWebService: bridge.startWebService } : {}),
    ...(bridge.openInBrowser ? { openInBrowser: bridge.openInBrowser } : {}),
    canAddRemoteWorkspace: false,
  };
}

const ConnectDevicesAdapterContext = createContext<ConnectDevicesHostAdapter>(
  webConnectDevicesHostAdapter,
);

export function ConnectDevicesAdapterProvider({
  adapter,
  children,
}: {
  readonly adapter: ConnectDevicesHostAdapter;
  readonly children: ReactNode;
}): ReactNode {
  return createElement(ConnectDevicesAdapterContext.Provider, { value: adapter }, children);
}

export function useConnectDevicesAdapter(): ConnectDevicesHostAdapter {
  return useContext(ConnectDevicesAdapterContext);
}
