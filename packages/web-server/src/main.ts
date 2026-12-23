/**
 * codexhost Web server entry point.
 *
 *   node --import tsx src/main.ts [--port 4400] [--host 127.0.0.1] [--data <dir>]
 *        [--adapters <dir>[,<dir>...]] [--harness <id>[,<id>...]]
 *        [--token <value>] [--trusted-proxy <ip>[,<ip>...]] [--public-url <url>] [--relay <control-host>] [--no-auth]
 *        [--dev-web-ui <apps/web-ui>]
 *
 * `--dev-web-ui` (or `CODEXHOST_DEV_WEB_UI`) serves the Web UI from that source checkout instead of
 * the packed copy and pushes rebuilt bundles to open pages (used by `npm start web` / `npm start app`).
 */

import { randomUUID } from "node:crypto";
import { requestRemoteSession } from "@codexhost/desktop-control";
import { PeerHostManager, createCompositeRemoteCall } from "./peer-host-manager.ts";
import { loadOrCreatePeerNodeId, PeerHostStore } from "./peer-host-store.ts";
import { PeerEndpointError, peerEndpoint, resolveServerVersion } from "./peer-manifest.ts";
import { servePeerAttachments } from "./peer-attachments-http.ts";
import { matchesImageETag } from "./peer-image-http.ts";
import { peerPairingEnabled, servePeerPairing } from "./peer-pairing-http.ts";
import { collectPeerShareOrigins, resolvePeerSelfOrigin } from "./peer-pairing.ts";
import { createPeerUpdateController } from "./peer-update-http.ts";
import { PeerLatestReleaseCache } from "./peer-latest-release.ts";
import { servePeerDelegation } from "./peer-delegation-http.ts";
import { startPeerDelegationBridge } from "./peer-delegation-bridge.ts";
import { attachPeerWatchNudge } from "./peer-watch-nudge.ts";
import { servePeerWorkspaceFiles } from "./peer-workspace-files-http.ts";
import { RemotePeerAttachments } from "./remote-peer-attachments.ts";
import { RemotePeerWorkspaceFiles } from "./remote-peer-workspace-files.ts";
import { WorkspaceFileSearchCache } from "./workspace-file-search.ts";
import { resolvePeerHarnessIcon } from "./peer-thread-source.ts";
import { existsSync, readFileSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { homedir, hostname } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import qrcode from "qrcode-terminal";
import { serveWorkspaceMedia } from "./workspace-video.ts";
import { createBrowserWebSocketServer } from "./browser-websocket.ts";
import { HotSwapListener, isBindConflictError } from "./hot-swap-listener.ts";
import {
  formatPortFallbackNotice,
  formatWebListenError,
  listenWithPortFallback,
  type ListenWithPortFallbackResult,
} from "./listen-port.ts";
import { createWebServer } from "./http-server.ts";
import { compressResponse } from "./compression.ts";
import { IMMUTABLE_CACHE, sendAsset as send, sendShellIndex } from "./static-response.ts";

import { registerAccessTokenRpc } from "./access-token-rpc.ts";
import {
  autostartState,
  registerBackgroundControls,
  takeNpmEntrypoint,
  type LanHostSwitchOutcome,
} from "./background-controls.ts";
import { registerUiExtensionRpc } from "./ui-extension-rpc.ts";
import { isHostExtensionHttpPath, serveHostExtensionHttp } from "./host-extension-http.ts";
import {
  downloadWorkspaceFile,
  issueWorkspaceDownloadTicket,
  listWorkspaceFileApplications,
  openWorkspaceFile,
  WorkspaceDownloadTickets,
} from "./workspace-file-actions.ts";
import { UI_EXTENSION_PAGE } from "./ui-extension-page.ts";
import { WebUiExtensions } from "./ui-extensions.ts";
import { AccessTokenStore } from "./access-tokens.ts";
import { SWITCH_TOKEN_SCRIPT } from "./auth-page.ts";
import { AccessAuth, CredentialConnections, LOCAL_CREDENTIAL, type RequestAuth } from "./auth.ts";
import {
  isLoopbackHost,
  isWildcardHost,
  networkAccessUrls,
  reachableNetworkUrls,
} from "./network-urls.ts";
import {
  startTailscaleTrustRefresh,
  tailscaleAddresses,
  tailscaleStatus,
} from "./tailscale-serve.ts";
import {
  GROUP_RECORD_INTERACTION_ANSWER_METHOD,
  HARNESS_ACCOUNTS_CHANGED_METHOD,
  PEER_WATCH_NUDGE_METHOD,
  PRODUCT_TELEMETRY_SIGNAL_METHOD,
  RELATED_THREAD_IMAGE_PATH,
  REMOTE_PEERS_CHANGED_EVENT,
  REMOTE_PEER_FILE_PROXY_PATH,
  updateCheckResultSchema,
  type WebNetworkAccessUrl,
} from "@codexhost/shared-contracts";
import { INTERNET_PEER_REFUSED, isLocalConnection, RequestTrust } from "./request-trust.ts";
import {
  attachPeerTerminalsMux,
  parsePeerWorkspaceTerminalScope,
  servePeerTerminalsRpc,
} from "./peer-terminals-http.ts";
import { RemotePeerTerminals } from "./remote-peer-terminals.ts";
import { WebProductTelemetry } from "./web-telemetry.ts";
import { RemoteRelay } from "./remote-relay/state.ts";
import { registerRelayPairRpc, registerRelayRpc } from "./remote-relay/rpc.ts";
import {
  PairingCancelledError,
  detectPairLocale,
  parsePairLocale,
  runWebPair,
} from "./web-pair.ts";
import { pairMessages } from "./web-pair-i18n.ts";
import {
  DESKTOP_SCREENSHOT_DISPLAYS_PATH,
  DESKTOP_SCREENSHOT_PATH,
} from "@codexhost/shared-contracts/desktop-screenshot";
import { DesktopScreenshots } from "./desktop-screenshot.ts";
import {
  SIDEBAR_BROWSER_FORWARD_PATH,
  SIDEBAR_BROWSER_PATH,
} from "@codexhost/shared-contracts/sidebar-browser";
import { PeerPortForwardClient, serveSidebarBrowserForward } from "./peer-port-forward-client.ts";
import {
  createCodexHostInternalPortsCollector,
  PEER_PORT_FORWARD_PATH,
  PeerPortForwardServer,
} from "./peer-port-forward-server.ts";
import { SidebarBrowserDirect, sidebarDirectStunUrls } from "./sidebar-browser-direct.ts";
import { SidebarBrowser } from "./sidebar-browser.ts";
import { registerMisc } from "./misc.ts";
import { PushNotifier, type PushMessage } from "./push.ts";
import { ChPushNotifications } from "./ch-push-notifications.ts";
import { CLIENT_GLOBALS, CLIENT_PLUGINS, HMR_CLIENT_PLUGIN } from "./plugins.ts";
import { ChSessions } from "./ch-sessions.ts";
import { SEARCH_INDEX_FILENAME } from "./session-message-search.ts";
import { registerWatchSets } from "./watch-sets.ts";
import { RelatedThreadsService } from "./related-threads.ts";
import { WebHarnessDisplaySettings } from "./harness-display-settings.ts";
import { WebHarnessPreferences } from "./harness-preferences.ts";
import { createChHostClient } from "./ch-host-client.ts";
import { RemoteSessions, remoteSessionId } from "./remote-sessions.ts";
import { DesktopSshFiles } from "./desktop-ssh-files.ts";
import { isLocalOwnerRequest, serveChClientGateway } from "./ch-client-gateway.ts";
import { DshWebServices, type WebPluginRuntime } from "./dsh-web-services.ts";
import { createOfficeEngine } from "./office-engine.ts";
import { harnessIconStyles } from "./harness-icon-styles.ts";
import { Settings } from "./settings.ts";
import { formatWebStartup } from "./startup-display.ts";
import { DataDir } from "./store.ts";
import { StateVectorTracker, stateVectorKeysForRealtimeEvent } from "./state-vector.ts";
import { EventHub, RpcRegistry, StreamRegistry } from "./transport.ts";
import type { SessionListTiming } from "./session-list-timing.ts";
import { WebAssets, type WebAssetOptions } from "./web-assets.ts";
import { DEV_WEB_UI_ENV, resolveDevWebUi, SHELL_EVENTS_PATH, WebShellReload } from "./web-hmr.ts";
import { Workspaces } from "./workspaces.ts";
import { nativeProjectCommands } from "./ch-project-commands.ts";
import { inspectImage, readImageFile, WebImages } from "./web-images.ts";
import { WebFiles } from "./web-files.ts";
import { serveFileUpload } from "./ch-file-upload-http.ts";
import { WebRoles } from "./roles.ts";
import { remoteGroupRoomId, WebGroups } from "./groups.ts";
import { WebGit } from "./web-git.ts";
import {
  GROUP_ATTACHMENT_DOWNLOAD_PATH,
  GROUP_ATTACHMENT_IMAGE_PATH,
  GROUP_ATTACHMENT_UPLOAD_PATH,
  serveGroupAttachmentDownload,
  serveGroupAttachmentImage,
  serveGroupAttachmentUpload,
  type RemoteGroupAttachmentsProxy,
} from "./group-attachments-http.ts";
import {
  PEER_ROLE_AVATAR_PREFIX,
  serveCatalogRoleAvatar,
  servePeerRoleAvatar,
  serveCustomRoleAvatar,
  serveRoleAvatarUpload,
} from "./role-avatars-http.ts";
import { registerVoiceStatus, serveVoiceTranscription } from "./voice-http.ts";
import { defaultWebDataDirectory, resolveWebBundledPluginSource } from "./data-paths.ts";
import { readRunningHostRuntime, snapshotPackagedHost } from "./packaged-host.ts";
import {
  hasExplicitServicePort,
  publicAccessUrl,
  readLocalComputerName,
  readServiceOptions,
  saveLocalComputerName,
  saveServiceOptions,
  SETTINGS_CHANGED_EXIT_CODE,
} from "./background-service.ts";
import {
  resolveDefaultLocalComputerName,
  resolveLocalComputerNameState,
  type LocalComputerNameStore,
} from "./local-computer-name.ts";

declare const CODEXHOST_RELEASE_WEB: boolean;
declare const CODEXHOST_SERVER_VERSION: string;
const RELEASE_WEB = typeof CODEXHOST_RELEASE_WEB !== "undefined" && CODEXHOST_RELEASE_WEB;

/** The release entry is in app/web-modules; the standalone packed entry is in app/. */
const DISTRIBUTION_ROOT = resolve(import.meta.dirname, "..");
const PACKED_WEB = join(DISTRIBUTION_ROOT, "web");
const PACKED = existsSync(join(PACKED_WEB, "plugins.json"));
const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const SERVER_VERSION = resolveServerVersion(
  typeof CODEXHOST_SERVER_VERSION === "string" ? CODEXHOST_SERVER_VERSION : undefined,
  [join(DISTRIBUTION_ROOT, "package.json"), join(REPO_ROOT, "package.json")],
);
// A packed Web distribution ships the subprocess runner as JavaScript beside
// the server bundle; the source package's TypeScript entry is not runnable.
if (PACKED) {
  const runner = join(import.meta.dirname, "subprocess-runner.mjs");
  if (existsSync(runner)) process.env.CODEXHOST_SUBPROCESS_RUNNER ??= runner;
}
function defaultAdapterRoots(): string {
  return PACKED
    ? join(DISTRIBUTION_ROOT, "adapters")
    : resolve(REPO_ROOT, "packages/host-runtime/dist/plugins");
}

const developmentOptions = {
  "ch-cdp": { type: "string" },
  "ch-control-directory": { type: "string" },
  "no-auth": { type: "boolean", default: false },
  "dev-web-ui": { type: "string" },
  "web-build-root": { type: "string" },
  "tailscale-refresh-ms": { type: "string" },
} as const;
const { values } = parseArgs({
  options: {
    "session-source": { type: "string", default: "codexhost" },
    ...((RELEASE_WEB ? {} : developmentOptions) as typeof developmentOptions),
    "ch-launcher": { type: "string" },
    "ch-host-runtime": { type: "string" },
    "ch-node": { type: "string" },
    "ch-data": { type: "string" },
    "ch-codex-home": { type: "string" },
    "ch-plugins": { type: "string" },
    background: { type: "boolean", default: false },
    pair: { type: "boolean", default: false },
    "login-url-file": { type: "string" },
    lang: { type: "string" },
    lan: { type: "boolean", default: false },
    yes: { type: "boolean", default: false },
    "non-interactive": { type: "boolean", default: false },
    json: { type: "boolean", default: false },
    "save-service-options": { type: "boolean", default: false },
    "ready-file": { type: "string" },
    port: { type: "string" },
    host: { type: "string" },
    data: {
      type: "string",
      default: process.env.CODEXHOST_WEB_DATA,
    },
    adapters: { type: "string" },
    harness: { type: "string", default: process.env.CODEXHOST_HARNESSES },
    workspace: {
      type: "string",
      default: process.env.CODEXHOST_DEFAULT_WORKSPACE ?? join(homedir(), "codexhost-workspace"),
    },
    token: { type: "string", default: process.env.CODEXHOST_WEB_TOKEN },
    "trusted-proxy": { type: "string" },
    "public-url": { type: "string" },
    relay: { type: "string" },
    "import-recent": { type: "string", default: process.env.CODEXHOST_IMPORT_RECENT },
    "safe-mode": { type: "boolean", default: false },
  },
  allowPositionals: false,
});

if (values["session-source"] !== "codexhost") throw new Error("Unknown --session-source");

if (values.pair) {
  let loginUrl = "";
  const loginUrlFile = values["login-url-file"];
  try {
    if (loginUrlFile !== undefined) {
      try {
        loginUrl = readFileSync(loginUrlFile, "utf8");
      } finally {
        rmSync(loginUrlFile, { force: true });
      }
    } else if (!process.stdin.isTTY) {
      loginUrl = readFileSync(0, "utf8");
    } else {
      throw new Error("Web pairing requires --login-url-file or a piped login URL on stdin.");
    }
    await runWebPair(loginUrl, {
      ...(values.relay === undefined ? {} : { relay: values.relay }),
      lan: values.lan,
      ...(values["public-url"] === undefined ? {} : { publicUrl: values["public-url"] }),
      ...(values["trusted-proxy"] === undefined ? {} : { trustedProxy: values["trusted-proxy"] }),
      ...(values.lang === undefined ? {} : { lang: values.lang }),
      json: values.json,
      yes: values.yes,
      nonInteractive: values["non-interactive"],
    });
  } catch (error) {
    if (error instanceof PairingCancelledError) {
      if (!values.json) {
        const locale =
          error.locale ??
          (values.lang !== undefined
            ? (() => {
                try {
                  return parsePairLocale(values.lang);
                } catch {
                  return detectPairLocale();
                }
              })()
            : detectPairLocale());
        await new Promise<void>((resolve) => {
          process.stdout.write(`${pairMessages(locale).cancelled}\n`, () => resolve());
        });
      }
      process.exit(0);
    }
    process.exitCode = 1;
    const message = error instanceof Error ? error.message : "Web pairing failed";
    await new Promise<void>((resolve) => {
      process.stderr.write(`${message}\n`, () => resolve());
    });
  }
  process.exit();
}

const dataRoot = resolve(
  values.data ??
    defaultWebDataDirectory(
      values["ch-data"] ??
        (values["ch-control-directory"]
          ? dirname(resolve(values["ch-control-directory"]))
          : undefined),
    ),
);
const data = new DataDir(dataRoot);
const directIceServers = sidebarDirectStunUrls(process.env.CODEXHOST_WEB_STUN_URLS);
if (values["save-service-options"]) {
  try {
    process.exit(saveServiceOptions(data, values) ? SETTINGS_CHANGED_EXIT_CODE : 0);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
if (!values.background && values.relay !== undefined)
  saveServiceOptions(data, { relay: values.relay });
const serviceOptions = readServiceOptions(data);
const background = values.background ? serviceOptions : undefined;
const explicitPort = background
  ? hasExplicitServicePort(data)
  : values.port !== undefined || process.env.CODEXHOST_WEB_PORT !== undefined;
if (background) {
  values.host = background.host;
  values.port = String(background.port);
} else {
  values.host ??= process.env.CODEXHOST_WEB_HOST ?? "127.0.0.1";
  values.port ??= process.env.CODEXHOST_WEB_PORT ?? "4400";
}
const publicUrl = background
  ? background.publicUrl
  : (values["public-url"] ?? process.env.CODEXHOST_WEB_PUBLIC_URL);
const trustedProxies = background
  ? background.trustedProxies
  : (values["trusted-proxy"] ?? process.env.CODEXHOST_WEB_TRUSTED_PROXIES);
const publicUrls: WebNetworkAccessUrl[] =
  publicUrl === undefined ? [] : [{ kind: "public", url: publicAccessUrl(publicUrl) }];
const trust = new RequestTrust(trustedProxies, { internetPeers: publicUrl !== undefined });
let listenHost = values.host as string;
// Peers in 100.64.0.0/10 are admitted only over this computer's own Tailscale addresses; keep them
// current even when no page asks. A loopback-only listener never sees such peers.
let stopTailscaleAddressRefresh: (() => void) | undefined;
function syncTailscaleAddressRefresh(host: string): void {
  if (isLoopbackHost(host)) {
    stopTailscaleAddressRefresh?.();
    stopTailscaleAddressRefresh = undefined;
    return;
  }
  if (stopTailscaleAddressRefresh !== undefined) return;
  const refreshTailscaleAddresses = async (forceRefresh = false): Promise<void> => {
    trust.tailscaleAddresses = new Set(await tailscaleAddresses(undefined, { forceRefresh }));
  };
  void refreshTailscaleAddresses();
  const addressTimer = setInterval(() => void refreshTailscaleAddresses(true), 30_000);
  addressTimer.unref();
  stopTailscaleAddressRefresh = () => clearInterval(addressTimer);
}
syncTailscaleAddressRefresh(listenHost);
const accessTokens =
  values["no-auth"] === true
    ? undefined
    : new AccessTokenStore(data, values.token === undefined ? {} : { token: values.token });
const connections = new CredentialConnections();
const auth = accessTokens && new AccessAuth(accessTokens, trust, connections);
const stateVector = new StateVectorTracker();
const rpc = new RpcRegistry(stateVector);
const streams = new StreamRegistry();
const events = new EventHub(homedir(), stateVector);
const displayDirectory = resolve(
  values["ch-data"] ??
    (values["ch-control-directory"]
      ? dirname(resolve(values["ch-control-directory"]))
      : join(homedir(), ".codexhost")),
);
const displayEntries = () => displaySettings.entries();
const enabledHarnesses =
  values.harness === undefined || values.harness === "all"
    ? undefined
    : new Set(values.harness.split(","));
const workspaces = new Workspaces(data, resolve(values.workspace as string), true);
const packagedHost =
  PACKED && !values["ch-cdp"] && !values["ch-host-runtime"]
    ? await (async () => {
        const runningRuntime = await readRunningHostRuntime(displayDirectory).catch(() => null);
        return snapshotPackagedHost(
          DISTRIBUTION_ROOT,
          displayDirectory,
          runningRuntime ? { activeBuildDirs: [runningRuntime] } : undefined,
        );
      })()
    : DISTRIBUTION_ROOT;
const pluginSource = resolveWebBundledPluginSource(values, defaultAdapterRoots());
const launcher = resolve(
  values["ch-launcher"] ??
    (PACKED
      ? join(packagedHost, "native", process.platform === "win32" ? "codexhost.exe" : "codexhost")
      : join(
          REPO_ROOT,
          "target/debug",
          process.platform === "win32" ? "codexhost.exe" : "codexhost",
        )),
);
const npmEntrypoint = takeNpmEntrypoint();
const desktopScreenshots = new DesktopScreenshots([launcher]);
const chHost = await createChHostClient({
  launch: {
    launcher,
    ...(values["ch-node"] ? { node: resolve(values["ch-node"]) } : {}),
    runtime: resolve(
      values["ch-host-runtime"] ??
        (PACKED
          ? join(packagedHost, "app/host-runtime.mjs")
          : join(REPO_ROOT, "packages/host-runtime/dist/main.js")),
    ),
    dataDirectory: resolve(
      values["ch-data"] ??
        (values["ch-control-directory"]
          ? dirname(resolve(values["ch-control-directory"]))
          : join(homedir(), ".codexhost")),
    ),
    bundledPlugins:
      PACKED && pluginSource === resolve(DISTRIBUTION_ROOT, "adapters")
        ? join(packagedHost, "adapters")
        : pluginSource,
    ...(values["ch-codex-home"] ? { codexHome: resolve(values["ch-codex-home"]) } : {}),
    environment: npmEntrypoint,
  },
  ...(values["ch-data"] && !values["ch-control-directory"]
    ? { directory: join(resolve(values["ch-data"]), "client-hosts") }
    : {}),
  ...(values["ch-cdp"] ? { cdp: values["ch-cdp"] } : {}),
  ...(values["ch-control-directory"] ? { directory: values["ch-control-directory"] } : {}),
});
const displaySettings: WebHarnessDisplaySettings = new WebHarnessDisplaySettings(
  chHost,
  displayDirectory,
  events,
);
const preferences: WebHarnessPreferences = new WebHarnessPreferences(chHost, events);
const images = new WebImages(data);
const files = new WebFiles(data, images);
const sharedWorkspaceSearchCache = new WorkspaceFileSearchCache();
const sessions = new ChSessions(
  chHost,
  workspaces,
  events,
  images,
  files,
  displayEntries,
  preferences,
  enabledHarnesses,
  (path, action, application) => openWorkspaceFile(launcher, path, action, application),
  sharedWorkspaceSearchCache,
  (path) => listWorkspaceFileApplications(launcher, path),
  data.path("cache", SEARCH_INDEX_FILENAME),
);
const resolveLocalTerminalWorkspaceRoot = (scopeId: string): string | undefined => {
  const peerWorkspace = parsePeerWorkspaceTerminalScope(scopeId);
  if (peerWorkspace !== undefined) {
    const match = workspaces
      .list()
      .find((w) => !w.remote && w.workspaceId === peerWorkspace.workspaceId);
    return match?.path;
  }
  return sessions.terminalWorkspaceRoot(scopeId);
};
const ensureLocalTerminalWorkspaceRoot = async (
  scopeId: string,
  signal?: AbortSignal,
): Promise<string | undefined> => {
  const existing = resolveLocalTerminalWorkspaceRoot(scopeId);
  if (existing !== undefined) return existing;
  if (parsePeerWorkspaceTerminalScope(scopeId) !== undefined) return undefined;
  await sessions.ensureLocalWorkspaceRoot(scopeId, signal);
  return sessions.terminalWorkspaceRoot(scopeId);
};
// The right Sidebar's DSH backend runs in this process; a failure disables the
// panel without taking Web down.
const dsh = await DshWebServices.open({
  workspaceRoot: resolve(values.workspace as string),
  threadWorkspace: resolveLocalTerminalWorkspaceRoot,
  fileWorkspace: (id) => sessions.fileWorkspaceRoot(id),
  ensureFileWorkspace: (id, signal) => sessions.ensureLocalWorkspaceRoot(id, signal),
  ...(RELEASE_WEB
    ? {
        ensureOfficeEngine: createOfficeEngine(
          dataRoot,
          JSON.parse(readFileSync(join(import.meta.dirname, "office-engines.json"), "utf8")),
        ),
      }
    : {}),
}).catch((error: unknown) => {
  console.warn(
    "[right-sidebar] unavailable:",
    error instanceof Error ? error.message : String(error),
  );
  return undefined;
});
const settings = new Settings(data, events);
const push = new PushNotifier(data);
const downloadTickets = new WorkspaceDownloadTickets();
if (accessTokens !== undefined) {
  push.retainOwners((owner) => owner === LOCAL_CREDENTIAL || accessTokens.has(owner));
  accessTokens.onRevoked((id) => {
    connections.revoke(id);
    push.dropOwner(id);
    downloadTickets.revokeOwner(id);
  });
}
const broadcastNotification = (message: PushMessage): void => {
  events.emit("codexhost/notification", message);
};
const hasNotificationListeners = (): boolean => events.clientCount > 0;
const pushNotifications = chHost.realtime
  ? new ChPushNotifications(chHost.realtime, push, {
      onNotification: broadcastNotification,
      hasListeners: hasNotificationListeners,
    })
  : undefined;
const devWebUi = resolveDevWebUi(values["dev-web-ui"], process.env[DEV_WEB_UI_ENV], RELEASE_WEB);
const devBuildRoot =
  !RELEASE_WEB && values["web-build-root"] !== undefined
    ? resolve(values["web-build-root"])
    : undefined;
const tailscaleRefreshMs =
  !RELEASE_WEB && values["tailscale-refresh-ms"] !== undefined
    ? Number(values["tailscale-refresh-ms"])
    : undefined;
if (
  tailscaleRefreshMs !== undefined &&
  (!Number.isFinite(tailscaleRefreshMs) || tailscaleRefreshMs <= 0)
) {
  throw new Error("--tailscale-refresh-ms must be a positive number");
}
const assetOptions: WebAssetOptions =
  PACKED && devWebUi === undefined
    ? {
        packedRoot: PACKED_WEB,
        plugins: [],
        diskBackedBuiltins: true,
        globals: CLIENT_GLOBALS,
        title: "CodexHost",
      }
    : {
        repoRoot: devWebUi ?? resolve(REPO_ROOT, "apps/web-ui"),
        ...(devBuildRoot !== undefined && devWebUi === undefined
          ? { buildRoot: devBuildRoot }
          : {}),
        plugins: CLIENT_PLUGINS,
        diskBackedBuiltins: devWebUi === undefined,
        globals: { ...CLIENT_GLOBALS, __CODEXHOST_DEV_WEB_UI__: devWebUi !== undefined },
        title: "CodexHost",
      };
let builtInAssets: WebAssets | undefined = values["safe-mode"]
  ? undefined
  : new WebAssets({ ...assetOptions, deferClients: true });
let cachedRecoveryAssets: WebAssets | undefined;
const getRecoveryAssets = (): WebAssets =>
  (cachedRecoveryAssets ??= new WebAssets({
    ...assetOptions,
    plugins: CLIENT_PLUGINS.filter((id) => id !== HMR_CLIENT_PLUGIN),
  }));
const extensions = new WebUiExtensions(data, {
  safeMode: values["safe-mode"],
  validate: (externalPlugins) => {
    new WebAssets({ ...assetOptions, externalPlugins });
  },
  apply: async (externalPlugins, changedId) => {
    if (pluginRuntime === undefined) throw new Error("The Web plugin runtime is unavailable");
    const result = await pluginRuntime.update(externalPlugins, changedId);
    stateVector.bump("extensionsRev");
    return result;
  },
});
await extensions.cleanup();
let assets = values["safe-mode"] ? getRecoveryAssets() : builtInAssets!;
let pluginRuntime: WebPluginRuntime | undefined;
let listeningPort = Number(values.port);
if (!values["safe-mode"]) {
  try {
    if (dsh === undefined) throw new Error("The DSH Web backend is unavailable");
    pluginRuntime = await dsh.loadPlugins({
      packages: [],
      builtins: builtInAssets!.clientSources(),
      watchBundles: devWebUi !== undefined,
      diskBackedBuiltins: devWebUi === undefined,
      address: () => ({ host: listenHost, port: listeningPort }),
      reserved: [
        ...["/api", "/plugins", "/assets", "/harness-icons", "/role-avatars", "/group-avatars"].map(
          (path) => ({
            kind: "prefix" as const,
            path,
          }),
        ),
        ...[
          "/",
          "/index.html",
          "/extensions",
          "/favicon.ico",
          "/favicon.svg",
          "/favicon-dark.svg",
          "/manifest.webmanifest",
          "/apple-touch-icon.png",
          "/apple-touch-icon-precomposed.png",
          "/apple-touch-icon-180x180.png",
          "/apple-touch-icon-180x180-precomposed.png",
          "/icon-192.png",
          "/icon-512.png",
          "/sw.js",
          "/codexhost-settings.js",
          SIDEBAR_BROWSER_PATH,
        ].map((path) => ({ kind: "exact" as const, path })),
      ],
    });
    assets = new WebAssets({ ...assetOptions, clients: pluginRuntime.clients });
    builtInAssets = undefined;
    // Validate saved packages before executing their entries, as on explicit enable.
    const savedExternalPlugins = extensions.plugins();
    if (savedExternalPlugins.length > 0) {
      new WebAssets({ ...assetOptions, externalPlugins: savedExternalPlugins });
    }
    await extensions.restore();
  } catch (error) {
    // A saved selection may be invalid while the empty runtime and its transport
    // remain usable for recovery management. Core backend services stay mounted.
    extensions.composed(
      [],
      error instanceof Error ? error.message : "Extension composition failed.",
    );
    console.warn("[extensions] using built-in UI; manage extensions at /extensions");
  }
}
const shellReload = devWebUi === undefined ? undefined : new WebShellReload(assets);

streams.register("$events", events.handler);
workspaces.register(
  rpc,
  streams,
  nativeProjectCommands(
    chHost,
    workspaces,
    () => sessions.refreshProjects(),
    (sessionId, projectId) => sessions.assignNativeProject(sessionId, projectId),
  ),
);
sessions.register(rpc, streams);
const relatedThreads = new RelatedThreadsService({
  host: chHost,
  events,
  resolveAlias: (id) => sessions.resolveCanonicalId(id),
  harnessName: (harnessId) => sessions.harnessDisplayName(harnessId),
  isHostOnline: () => sessions.isHostOnline(),
  webImages: images,
  reconcileInteractions: (threadId) => sessions.reconcileSideChatInteractions(threadId),
});
relatedThreads.register(rpc, streams);
const stopWatchSets = registerWatchSets(rpc, chHost, relatedThreads, events);
sessions.registerCommands(rpc);
sessions.registerImport(rpc);
let peerEpoch: string | undefined = chHost.realtime ? undefined : randomUUID();
const peerEpochWaiters = new Set<() => void>();
const stopEpoch = chHost.realtime?.subscribe((event) => {
  if (event.type === "hello") {
    peerEpoch = event.cursor.epoch;
    for (const notify of peerEpochWaiters) notify();
    peerEpochWaiters.clear();
  } else if (event.type === "connection" && !event.online) {
    peerEpoch = undefined;
  }
});
// Only an explicit Host notification reaches browsers: a `hello` replay after a
// reconnect must not read as a cache change.
const stopHarnessAccountsChanged = chHost.realtime?.subscribe((event) => {
  if (event.type !== "harness-accounts-changed") return;
  events.emit(
    HARNESS_ACCOUNTS_CHANGED_METHOD,
    event.harnessId === undefined ? {} : { harnessId: event.harnessId },
  );
});
let stateVectorRealtimeInitialized = false;
const stopStateVectorRealtime = chHost.realtime?.subscribe((event) => {
  if (event.type === "hello") {
    if (stateVectorRealtimeInitialized) stateVector.bumpAll();
    stateVectorRealtimeInitialized = true;
    return;
  }
  if (event.type === "connection") {
    if (event.online) stateVector.bumpAll();
    return;
  }
  const keys = stateVectorKeysForRealtimeEvent(event);
  if (keys.length > 0) stateVector.bumpMany(keys);
});
async function resolvePeerEpoch(): Promise<string | undefined> {
  if (peerEpoch !== undefined || !chHost.realtime) return peerEpoch;
  await new Promise<void>((resolveWait) => {
    const done = () => {
      clearTimeout(timer);
      peerEpochWaiters.delete(done);
      resolveWait();
    };
    const timer = setTimeout(done, 3000);
    timer.unref();
    peerEpochWaiters.add(done);
  });
  return peerEpoch;
}
const peerAttachments = new RemotePeerAttachments();
const localPeerNodeId = loadOrCreatePeerNodeId(data);
const allowLoopbackPeers = process.env.CODEXHOST_ALLOW_LOOPBACK_PEERS === "1";
const peerUpdateController = createPeerUpdateController({
  chHost,
  currentVersion: SERVER_VERSION,
});
const peerLatestRelease = new PeerLatestReleaseCache({
  checkLocalUpdate: async () => {
    const realtime = chHost.realtime;
    if (!realtime) return null;
    const raw = await realtime.request("codexhost/update/check", {}, 10_000);
    if (raw === null || raw === undefined) return null;
    return updateCheckResultSchema.parse(raw);
  },
  onUpdated: () => {
    events.emit(REMOTE_PEERS_CHANGED_EVENT);
  },
});
const peerManager = new PeerHostManager(
  new PeerHostStore(data),
  async () => [
    ...(await readNetworkAccess()).networkUrls.map((u) => u.url),
    ...["localhost", "127.0.0.1", "[::1]"].map((host) => `http://${host}:${listeningPort}`),
  ],
  events,
  {
    allowLoopback: allowLoopbackPeers,
    localNodeId: localPeerNodeId,
    localVersion: SERVER_VERSION,
    latestRelease: peerLatestRelease,
    launcherPath: launcher,
    projector: (threadId) => peerAttachments.projector(threadId),
    onPeerRealtime: (hostId, realtime) => {
      const peerNotifications = new ChPushNotifications(realtime, push, {
        onNotification: broadcastNotification,
        hasListeners: hasNotificationListeners,
        sessionId: (threadId) => remoteSessionId(hostId, threadId),
        roomId: (roomId) => remoteGroupRoomId(hostId, roomId),
      });
      const peerWatchNudge = attachPeerWatchNudge({
        hostId,
        peerRealtime: realtime,
        includeGroupEvents: true,
        sendNudge: (params) =>
          chHost.realtime?.request(PEER_WATCH_NUDGE_METHOD, params as Record<string, unknown>),
      });
      return () => {
        peerNotifications.close();
        peerWatchNudge.close();
      };
    },
    resolveSelfShare: async (preferredOrigin) => {
      if (!accessTokens) return { error: "Remote access tokens are disabled on this Host" };
      const { networkUrls } = await readNetworkAccess();
      const self = resolvePeerSelfOrigin(
        networkUrls,
        preferredOrigin,
        allowLoopbackPeers ? `http://127.0.0.1:${listeningPort}` : undefined,
      );
      if ("error" in self) return self;
      return {
        origin: self.origin,
        token: accessTokens.current().secret,
        name: hostname().trim().slice(0, 120) || new URL(self.origin).hostname.slice(0, 120),
      };
    },
  },
);
const defaultLocalComputerName = resolveDefaultLocalComputerName();
const localComputerNameStore: LocalComputerNameStore = {
  get: () => resolveLocalComputerNameState(readLocalComputerName(data), defaultLocalComputerName),
  set: (name) =>
    resolveLocalComputerNameState(saveLocalComputerName(data, name), defaultLocalComputerName),
};
peerManager.register(rpc, {
  localNameStore: localComputerNameStore,
  localDelegationAvailable: () =>
    process.env.CODEXHOST_DISABLE_PEER_DELEGATION !== "1" &&
    chHost.realtime?.peerDelegationSupported?.() === true,
  localHarnesses: async () => {
    const catalog = await sessions.catalog.models().catch(() => undefined);
    return (catalog?.groups ?? []).map((group) => ({ id: group.id, name: group.name }));
  },
});
const peerDelegationBridge = await startPeerDelegationBridge({
  peerManager,
  peerAttachments,
  dataDirectory: displayDirectory,
}).catch((error: unknown) => {
  console.warn(
    "[remote-peers] delegation bridge unavailable:",
    error instanceof Error ? error.message : String(error),
  );
  return undefined;
});
const remoteSessions = new RemoteSessions(
  events,
  createCompositeRemoteCall(peerManager, requestRemoteSession),
  workspaces,
  peerManager,
  peerAttachments,
  new DesktopSshFiles(events, localPeerNodeId),
);
const bridgePort = (() => {
  const parsed = peerDelegationBridge?.descriptor.endpoint
    ? URL.parse(peerDelegationBridge.descriptor.endpoint)
    : null;
  const port = parsed?.port ? Number.parseInt(parsed.port, 10) : 0;
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
})();
const chControlDirectory = values["ch-control-directory"]
  ? resolve(values["ch-control-directory"])
  : values["ch-data"]
    ? join(resolve(values["ch-data"]), "client-hosts")
    : undefined;
const collectStaticInternalPorts = createCodexHostInternalPortsCollector({
  dataDirectory: displayDirectory,
  ...(chControlDirectory === undefined ? {} : { controlDirectory: chControlDirectory }),
  extraPorts: () => [
    listeningPort,
    ...(bridgePort === undefined ? [] : [bridgePort]),
    ...peerManager.managedLoopbackPorts(),
  ],
});
const peerPortForwardClient = new PeerPortForwardClient({
  isPortReserved: (port) => collectStaticInternalPorts().has(port),
});
const peerPortForwardServer = new PeerPortForwardServer({
  getBlockedPorts: () => {
    const ports = collectStaticInternalPorts();
    for (const port of peerPortForwardClient.boundLocalPorts()) ports.add(port);
    return ports;
  },
});
peerManager.onChange = (hostId) => {
  if (hostId !== undefined) {
    if (peerManager.client(hostId)?.record.enabled !== true) {
      peerPortForwardClient.closePeer(hostId);
    }
    remoteTerminals.syncPeer(hostId);
  }
  stateVector.bumpMany(["catalogRev", "workspaceRev"]);
  remoteSessions.hostsChanged(hostId);
};
const previousPeerOnConnection = peerManager.onConnection;
peerManager.onConnection = (hostId, online) => {
  if (!online) {
    peerPortForwardClient.closePeer(hostId);
    if (peerManager.client(hostId)?.state !== "connected") {
      remoteTerminals.dropPeer(hostId);
    }
  }
  previousPeerOnConnection?.(hostId, online);
};
peerManager.onPeerRemoved = (hostId) => {
  try {
    workspaces.removeRemoteHostOrder(hostId);
  } finally {
    peerPortForwardClient.closePeer(hostId);
    remoteTerminals.dropPeer(hostId);
    stateVector.bumpMany(["catalogRev", "workspaceRev"]);
  }
};
remoteSessions.install(rpc, streams);
const remoteWorkspaceFiles = new RemotePeerWorkspaceFiles(remoteSessions);
const remoteTerminals = new RemotePeerTerminals(remoteSessions);
sessions.setRemoteFileSearch((sessionId, query, signal) =>
  remoteWorkspaceFiles.searchFiles(sessionId, query, signal),
);
streams.setFallback((endpoint, args, sink) => {
  if (remoteWorkspaceFiles.handleStream(endpoint, args, sink)) return true;
  if (remoteTerminals.handleStream(endpoint, args, sink)) return true;
  return dsh ? dsh.stream(endpoint, args, sink) : false;
});
preferences.register(rpc);
const roles = new WebRoles(chHost, events, {
  peer: (hostId) => peerManager.groupPeer(hostId),
  subscribe: (listener) => peerManager.onRolesChange(listener),
});
roles.register(rpc);
new WebGit(
  {
    fileWorkspaceRoot: (id) => sessions.fileWorkspaceRoot(id),
    ensureLocalWorkspaceRoot: (id, signal) => sessions.ensureLocalWorkspaceRoot(id, signal),
  },
  { dataDir: data },
).register(rpc);
const remoteGroupAttachments: RemoteGroupAttachmentsProxy = {
  peerClient: (hostId) => peerManager.client(hostId),
  uploadGroupAttachment: (peer, roomId, chunks, name, imageMediaType, contentLength) =>
    peerAttachments.uploadGroupAttachment(
      peer,
      roomId,
      chunks,
      name,
      imageMediaType,
      contentLength,
    ),
  serveGroupImage: (peer, attachmentId, request, response) =>
    peerAttachments.serveGroupImage(peer, attachmentId, request, response),
  serveGroupDownload: (peer, attachmentId, name, request, response) =>
    peerAttachments.serveGroupDownload(peer, attachmentId, name, request, response),
};
const groups = new WebGroups(
  chHost,
  events,
  {
    peers: () => peerManager.groupPeers(),
    peer: (hostId) => peerManager.groupPeer(hostId),
    memberHost: (hostId) => peerManager.memberHostMeta(hostId),
    subscribe: (listener) => peerManager.onGroupChange(listener),
  },
  {
    reconcileMemberInteractions: ({ hostId, threadId }) => {
      if (hostId !== undefined) {
        remoteSessions.reconcilePeerThreadInteractions(hostId, threadId);
      } else {
        sessions.reconcileSideChatInteractions(threadId);
      }
    },
  },
);
remoteSessions.setPeerQuestionAnsweredHandler(({ hostId, threadId, requestId, turnId, items }) => {
  void chHost
    .request(GROUP_RECORD_INTERACTION_ANSWER_METHOD, {
      hostId,
      threadId,
      requestId,
      ...(turnId !== undefined ? { turnId } : {}),
      items,
    })
    .catch(() => undefined);
});
sessions.setHiddenGroupVisibilityProvider(
  () => groups.sidebarVisibility(),
  () => groups.ensureSidebarVisibility(),
);
remoteSessions.setHiddenGroupVisibilityProvider(() => groups.sidebarVisibility());
groups.register(rpc);
displaySettings.register(rpc);
settings.register(rpc);
push.register(rpc);
const webTelemetry = new WebProductTelemetry({
  send: (signal) =>
    chHost.realtime?.request(PRODUCT_TELEMETRY_SIGNAL_METHOD, signal as Record<string, unknown>),
});
async function readNetworkAccessSnapshot(options?: { forceRefresh?: boolean }) {
  const { state: tailscale, addresses } = await tailscaleStatus(listeningPort, undefined, options);
  const host = listenHost;
  trust.trustLoopback = tailscale.status === "serving";
  trust.tailscaleAddresses = new Set(addresses);
  const serve: WebNetworkAccessUrl[] = [];
  if (tailscale.status === "serving") {
    serve.push({
      kind: tailscale.funnel ? "tailscale-funnel" : "tailscale-https",
      url: tailscale.url,
    });
  }
  if (relay.isOfficialV2DirectoryAllowed()) {
    void relay.refreshV2Nodes(options?.forceRefresh === true);
  }
  return {
    host,
    access: {
      tailscale,
      relay: relay.access,
      networkUrls: [
        ...publicUrls,
        ...(relay.state.status === "connected"
          ? [{ kind: "relay" as const, url: relay.state.url }]
          : []),
        ...serve,
        ...networkAccessUrls(host, listeningPort, undefined, trust.tailscaleAddresses),
      ],
      ...(background
        ? {
            directCandidates: networkAccessUrls(
              "0.0.0.0",
              listeningPort,
              undefined,
              trust.tailscaleAddresses,
            ),
          }
        : {}),
    },
  };
}
async function readNetworkAccess(options?: { forceRefresh?: boolean }) {
  return (await readNetworkAccessSnapshot(options)).access;
}
registerAccessTokenRpc(rpc, accessTokens, {
  port: () => listeningPort,
  onTailscaleState: (state) => {
    trust.trustLoopback = state.status === "serving";
  },
  access: async () => {
    const [{ host, access }, autostart] = await Promise.all([
      readNetworkAccessSnapshot({ forceRefresh: true }),
      background ? autostartState(launcher) : undefined,
    ]);
    return {
      ...access,
      ...(autostart === undefined
        ? {}
        : {
            background: { lan: isWildcardHost(host), autostart },
          }),
    };
  },
});
registerMisc(rpc, { events });
registerUiExtensionRpc(rpc, extensions);
registerVoiceStatus(rpc, chHost);

/** Harness icon URLs are stable; serve the cached copy while revalidating in the background.
 * `--dev-web-ui` keeps them fresh so icon changes show on reload. */
const HARNESS_ICON_CACHE =
  devWebUi === undefined ? "private, max-age=86400, stale-while-revalidate=604800" : "no-cache";

async function readBody(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<string | undefined> {
  // 50 MiB of image bytes plus base64/JSON overhead. Reject before parsing or saving.
  const limit = 72 * 1024 * 1024;
  const reject = () => {
    response
      .writeHead(413, { "content-type": "text/plain", "cache-control": "no-store" })
      .end("request too large");
    request.resume();
  };
  if (Number(request.headers["content-length"]) > limit) {
    reject();
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += (chunk as Buffer).length;
    if (size > limit) {
      reject();
      return;
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const resolveLocalWorkspaceRoot = async (
  response: ServerResponse,
  sessionId: string,
): Promise<string | undefined> => {
  if (!sessionId) return undefined;
  const cached = sessions.fileWorkspaceRoot(sessionId);
  if (cached !== undefined) return cached;
  const abort = new AbortController();
  const abortOnClose = () => {
    if (!response.writableEnded) abort.abort();
  };
  response.once("close", abortOnClose);
  try {
    await sessions.ensureLocalWorkspaceRoot(sessionId, abort.signal).catch(() => {});
  } finally {
    response.off("close", abortOnClose);
  }
  return sessions.fileWorkspaceRoot(sessionId);
};

const server = createWebServer((request, response) => {
  const url = request.url ?? "/";
  const pathname = url.split("?")[0] ?? "/";
  void (async () => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Content-Security-Policy", "frame-ancestors 'self'");
    if (!trust.admitsPeer(request)) {
      response
        .writeHead(403, {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          connection: "close",
        })
        .end(INTERNET_PEER_REFUSED);
      return;
    }
    if (trust.isRelay(request)) response.setHeader("Strict-Transport-Security", "max-age=31536000");
    if (
      pathname === "/api/workspace-file/download" &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      const requestUrl = new URL(url, "http://localhost");
      const ticket = requestUrl.searchParams.get("ticket");
      if (ticket !== null) {
        const grant = downloadTickets.resolve(ticket);
        if (grant === undefined) {
          response
            .writeHead(401, { "content-type": "text/plain", "cache-control": "no-store" })
            .end("download link expired");
          return;
        }
        await downloadWorkspaceFile(
          request,
          response,
          requestUrl,
          (id) => resolveLocalWorkspaceRoot(response, id),
          grant,
          remoteWorkspaceFiles,
        );
        return;
      }
    }
    let requestAuth: RequestAuth | undefined;
    if (auth !== undefined) {
      const admission = await auth.gate(request, response, pathname);
      if (admission.handled) return;
      requestAuth = admission.auth;
    }
    if (requestAuth !== undefined || auth === undefined) {
      webTelemetry.observeAuthenticatedHttp(request, pathname, trust, relay.access.kind);
    }
    if (isHostExtensionHttpPath(pathname)) {
      await serveHostExtensionHttp(chHost, trust, request, response, pathname, {
        requestAuth,
        safeMode: values["safe-mode"],
      });
      return;
    }
    if (
      pathname === "/api/workspace-file/download" &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      await downloadWorkspaceFile(
        request,
        response,
        new URL(url, "http://localhost"),
        (id) => resolveLocalWorkspaceRoot(response, id),
        undefined,
        remoteWorkspaceFiles,
      );
      return;
    }
    if (
      (pathname === "/api/workspace-file/media" || pathname === "/api/workspace-file/video") &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      await serveWorkspaceMedia(request, response, new URL(url, "http://localhost"), (id) =>
        resolveLocalWorkspaceRoot(response, id),
      );
      return;
    }
    if (pathname === "/api/file" && (request.method === "GET" || request.method === "HEAD")) {
      const params = new URL(url, "http://localhost").searchParams;
      const path = params.get("path");
      if (!path) {
        response
          .writeHead(400, { "Cache-Control": "private, no-store" })
          .end(request.method === "HEAD" ? undefined : "missing path");
        return;
      }
      try {
        const sessionId = params.get("sessionId");
        const image = inspectImage(
          readImageFile(
            path,
            sessionId ? () => sessions.markdownImageCwd(sessionId, path) : undefined,
          ),
        );
        const etag = `"${image.leaf}"`;
        const cacheHeaders = {
          "Cache-Control": "private, no-cache",
          ETag: etag,
          Vary: "Authorization, Cookie",
        };
        if (matchesImageETag(request.headers["if-none-match"], etag)) {
          response.writeHead(304, cacheHeaders).end();
          return;
        }
        response.writeHead(200, {
          ...cacheHeaders,
          "Content-Type": image.ref.mediaType,
          "Content-Length": image.bytes.length,
        });
        response.end(request.method === "HEAD" ? undefined : image.bytes);
      } catch {
        response
          .writeHead(404, { "Cache-Control": "private, no-store" })
          .end(request.method === "HEAD" ? undefined : "image unavailable");
      }
      return;
    }
    if (
      pathname === REMOTE_PEER_FILE_PROXY_PATH &&
      (request.method === "GET" || request.method === "HEAD")
    ) {
      await remoteSessions.servePeerFile(request, response);
      return;
    }
    if (pathname.startsWith("/api/peer/v1/")) {
      if (!requestAuth) {
        response.writeHead(401).end();
        return;
      }
      if (!trust.sameOrigin(request)) {
        response.writeHead(403).end();
        return;
      }
      const peerRoute = pathname.slice("/api/peer/v1/".length);
      if (peerRoute === "peers" || peerRoute === "peers/ssh-prepare") {
        await servePeerPairing(request, response, peerManager, peerRoute, requestAuth.credential);
        return;
      }
      if (peerRoute === "update") {
        await peerUpdateController.serve(request, response);
        return;
      }
      const sendPeerJson = async (status: number, value: unknown): Promise<void> => {
        const contentType = "application/json; charset=utf-8";
        const compressed = await compressResponse(
          Buffer.from(JSON.stringify(value)),
          contentType,
          request.headers["accept-encoding"],
        );
        if (response.destroyed || response.writableEnded || response.headersSent) return;
        response
          .writeHead(status, {
            "content-type": contentType,
            "cache-control": "no-store",
            ...compressed.headers,
          })
          .end(compressed.body);
      };
      const peerAttachmentsAvailable = Boolean(files && images);
      const peerWorkspaceFilesAvailable = Boolean(dsh);
      const peerTerminalsAvailable =
        Boolean(dsh) && process.env.CODEXHOST_DISABLE_PEER_TERMINALS !== "1";
      const peerDelegationAvailable =
        process.env.CODEXHOST_DISABLE_PEER_DELEGATION !== "1" &&
        chHost.realtime?.peerDelegationSupported?.() === true;
      if (peerRoute === "terminals/rpc") {
        await servePeerTerminalsRpc(request, response, {
          enabled: peerTerminalsAvailable,
          ...(dsh ? { dsh } : {}),
          resolveTerminalWorkspaceRoot: (scopeId, signal) =>
            ensureLocalTerminalWorkspaceRoot(scopeId, signal),
        });
        return;
      }
      if (peerRoute === "delegation") {
        await servePeerDelegation(request, response, {
          enabled: peerDelegationAvailable,
          chHost,
          credential: requestAuth.credential,
        });
        return;
      }
      if (
        peerRoute === "uploads" ||
        peerRoute === "prompt" ||
        peerRoute === "file" ||
        peerRoute === "group-attachments/upload" ||
        peerRoute === "group-attachments/image" ||
        peerRoute === "group-attachments/download"
      ) {
        if (!peerAttachmentsAvailable) {
          await sendPeerJson(404, { error: "Peer attachments unavailable" });
          return;
        }
        await servePeerAttachments(request, response, peerRoute, {
          sessions,
          files,
          images,
          rpc,
        });
        return;
      }
      if (
        peerRoute === "workspace-files/rpc" ||
        peerRoute === "workspace-files/download" ||
        peerRoute === "workspace-files/search"
      ) {
        const route =
          peerRoute === "workspace-files/rpc"
            ? "rpc"
            : peerRoute === "workspace-files/download"
              ? "download"
              : "search";
        await servePeerWorkspaceFiles(request, response, route, {
          resolveWorkspaceRoot: (threadId, signal) =>
            sessions.ensureLocalWorkspaceRoot(threadId, signal),
          ...(dsh ? { dsh } : {}),
          searchCache: sharedWorkspaceSearchCache,
        });
        return;
      }
      try {
        const body = request.method === "GET" ? "{}" : await readBody(request, response);
        if (body === undefined) return;
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(body);
        } catch {
          throw new PeerEndpointError(400, "Invalid JSON request body");
        }
        const result = await peerEndpoint(
          request.method ?? "",
          new URL(url, "http://localhost"),
          parsedBody,
          workspaces,
          rpc,
          await resolvePeerEpoch(),
          SERVER_VERSION,
          {
            attachments: peerAttachmentsAvailable,
            groupAttachments: peerAttachmentsAvailable,
            workspaceFiles: peerWorkspaceFilesAvailable,
            officePreview: peerWorkspaceFilesAvailable,
            terminals: peerTerminalsAvailable,
            delegation: peerDelegationAvailable,
            peerPairing: peerPairingEnabled(),
            extensionUpdateTracking: true,
            groupMemberSidebarVisibility: true,
            groupSharedMemory: true,
            groupLeaderMode: true,
            groupSharedMemoryMaxBytes: true,
            groupRoomAvatar: true,
            selfUpdate: Boolean(chHost.realtime),
            portForward: auth !== undefined,
            nodeId: peerManager.selfNodeId(),
            peerNodes: peerManager.peerNodes(),
            getShareOrigins: async () =>
              collectPeerShareOrigins((await readNetworkAccess()).networkUrls).slice(0, 16),
          },
        );
        await sendPeerJson(200, result);
      } catch (error) {
        if (error instanceof PeerEndpointError) {
          await sendPeerJson(error.status, { error: error.message });
        } else {
          console.error("[remote-peers] unexpected /api/peer/v1 error:", error);
          await sendPeerJson(500, { error: "Internal peer endpoint error" });
        }
      }
      return;
    }
    if (pathname.startsWith("/api/ch/v1/")) {
      if (!trust.sameOrigin(request)) {
        response
          .writeHead(403, { "content-type": "text/plain" })
          .end("cross-origin request rejected");
        return;
      }
      await serveChClientGateway(chHost, request, response, {
        authenticated: requestAuth !== undefined,
        safeMode: values["safe-mode"],
        localOwner: isLocalOwnerRequest(request, trust, auth !== undefined, requestAuth),
      });
      return;
    }
    if (request.method === "POST" && pathname.startsWith("/api/")) {
      if (!trust.sameOrigin(request)) {
        response
          .writeHead(403, { "content-type": "text/plain" })
          .end("cross-origin request rejected");
        return;
      }
      if (pathname === DESKTOP_SCREENSHOT_PATH) {
        await desktopScreenshots.serve(request, response);
        return;
      }
      if (pathname === SIDEBAR_BROWSER_FORWARD_PATH) {
        await serveSidebarBrowserForward(request, response, {
          resolveDraftHostId: (id) => remoteSessions.resolveDraftCanonicalId(id).hostId,
          getPeerClient: (hostId) => peerManager.client(hostId),
          forwardClient: peerPortForwardClient,
          isRelaySocket: trust.isRelay(request),
        });
        return;
      }
      if (pathname === DESKTOP_SCREENSHOT_DISPLAYS_PATH) {
        await desktopScreenshots.serveDisplays(request, response);
        return;
      }
      if (pathname === "/api/voice/transcribe") {
        await serveVoiceTranscription(chHost, dataRoot, request, response);
        return;
      }
      if (pathname === "/api/session/uploadFileBinary") {
        await serveFileUpload(sessions, request, response, trust.isRelay(request), remoteSessions);
        return;
      }
      if (pathname === "/api/codexhost/roles/avatar") {
        await serveRoleAvatarUpload(request, response, displayDirectory);
        return;
      }
      if (pathname === GROUP_ATTACHMENT_UPLOAD_PATH) {
        await serveGroupAttachmentUpload(files, request, response, remoteGroupAttachments);
        return;
      }
      if (pathname === "/api/workspace-file/download-ticket") {
        const body = await readBody(request, response);
        if (body === undefined) return;
        await issueWorkspaceDownloadTicket(
          response,
          body,
          (id) => resolveLocalWorkspaceRoot(response, id),
          downloadTickets,
          requestAuth?.credential,
          remoteWorkspaceFiles,
          request,
        );
        return;
      }
      const body = await readBody(request, response);
      if (body === undefined) return;
      if (await remoteWorkspaceFiles.handleApiRequest(request, body, response)) return;
      if (await remoteTerminals.handleApiRequest(request, body, response)) return;
      if (dsh && (await dsh.handleApiRequest(request, body, response))) return;
      let listTiming: SessionListTiming | undefined;
      let listOk = false;
      const rpcAbort = new AbortController();
      const abortRpc = () => {
        if (!response.writableEnded) rpcAbort.abort();
      };
      response.once("close", abortRpc);
      const afterResponse = (callback: () => void): void => {
        if (
          rpcAbort.signal.aborted ||
          response.destroyed ||
          response.closed ||
          response.writableFinished
        ) {
          queueMicrotask(callback);
          return;
        }
        let ran = false;
        const run = () => {
          if (ran) return;
          ran = true;
          response.off("finish", run);
          response.off("close", run);
          callback();
        };
        response.once("finish", run);
        response.once("close", run);
      };
      let reply: string;
      try {
        reply = await rpc.handleHttp(
          body,
          requestAuth,
          afterResponse,
          trust.isRelay(request),
          (timing, ok) => {
            listTiming = timing;
            listOk = ok;
          },
          rpcAbort.signal,
          isLocalConnection(request),
        );
      } finally {
        response.off("close", abortRpc);
      }
      if (rpcAbort.signal.aborted || response.destroyed || response.writableEnded) return;
      const contentType = "application/json; charset=utf-8";
      let encodedBytes: number | undefined;
      let responseReady = false;
      try {
        const compress = () =>
          compressResponse(Buffer.from(reply), contentType, request.headers["accept-encoding"]);
        const compressed = listTiming
          ? await listTiming.measure("compress", compress)
          : await compress();
        encodedBytes = compressed.body.length;
        response
          .writeHead(200, {
            "content-type": contentType,
            "cache-control": "no-store",
            ...compressed.headers,
            ...(listTiming ? { "server-timing": listTiming.serverTiming() } : {}),
          })
          .end(compressed.body);
        responseReady = true;
      } finally {
        listTiming?.report(listOk && responseReady, encodedBytes);
      }
      return;
    }
    if (pathname === "/extensions") {
      await send(request, response, {
        contentType: "text/html; charset=utf-8",
        body: Buffer.from(UI_EXTENSION_PAGE),
      });
      return;
    }
    if (pathname === "/" || pathname === "/index.html") {
      await sendShellIndex(request, response, {
        url,
        assets,
        recoveryAssets: { index: () => getRecoveryAssets().index() },
        ...(pluginRuntime === undefined
          ? {}
          : { renderIndex: (html) => pluginRuntime.renderIndex(html) }),
        ...(auth === undefined ? {} : { headScript: SWITCH_TOKEN_SCRIPT }),
      });
      return;
    }
    if (pathname === "/plugins/events" && pluginRuntime !== undefined) {
      await pluginRuntime.events(request, response);
      return;
    }
    if (shellReload !== undefined && pathname === SHELL_EVENTS_PATH) {
      shellReload.connect(request, response);
      return;
    }
    if (pathname.startsWith("/plugins/")) {
      await send(
        request,
        response,
        assets.plugin(url) ?? cachedRecoveryAssets?.plugin(url),
        url.includes("rev=") ? IMMUTABLE_CACHE : undefined,
      );
      return;
    }
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      pathname === GROUP_ATTACHMENT_IMAGE_PATH
    ) {
      await serveGroupAttachmentImage(images, request, response, remoteGroupAttachments);
      return;
    }
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      pathname === RELATED_THREAD_IMAGE_PATH
    ) {
      await relatedThreads.serveImage(request, response);
      return;
    }
    if (
      (request.method === "GET" || request.method === "HEAD") &&
      pathname === GROUP_ATTACHMENT_DOWNLOAD_PATH
    ) {
      await serveGroupAttachmentDownload(files, images, request, response, remoteGroupAttachments);
      return;
    }
    if (pathname.startsWith(PEER_ROLE_AVATAR_PREFIX)) {
      await servePeerRoleAvatar(request, response, pathname, peerManager);
      return;
    }
    if (pathname.startsWith("/role-avatars/")) {
      if (pathname.startsWith("/role-avatars/custom/")) {
        let filename: string | undefined;
        try {
          filename = decodeURIComponent(pathname.slice("/role-avatars/custom/".length));
        } catch {
          filename = undefined;
        }
        if (filename !== undefined) {
          await serveCustomRoleAvatar(request, response, displayDirectory, filename);
          return;
        }
      } else if (pathname.startsWith("/role-avatars/catalog/")) {
        let filename: string | undefined;
        try {
          filename = decodeURIComponent(pathname.slice("/role-avatars/catalog/".length));
        } catch {
          filename = undefined;
        }
        if (filename !== undefined) {
          await serveCatalogRoleAvatar(request, response, displayDirectory, filename);
          return;
        }
      } else if (pathname.startsWith("/role-avatars/builtin/")) {
        await send(
          request,
          response,
          assets.dist(pathname),
          url.includes("v=") ? IMMUTABLE_CACHE : undefined,
        );
        return;
      }
      response.writeHead(404, { "cache-control": "no-store" }).end();
      return;
    }
    if (pathname.startsWith("/group-avatars/")) {
      if (pathname.startsWith("/group-avatars/builtin/")) {
        await send(
          request,
          response,
          assets.dist(pathname),
          url.includes("v=") ? IMMUTABLE_CACHE : undefined,
        );
        return;
      }
      response.writeHead(404, { "cache-control": "no-store" }).end();
      return;
    }
    if (pathname.startsWith("/harness-icons/peer/")) {
      const asset = await resolvePeerHarnessIcon(peerManager, pathname);
      if (!asset) {
        response.writeHead(404, { "cache-control": "no-store" }).end();
        return;
      }
      if (asset.stale) {
        response.setHeader("X-CodexHost-Icon-Stale", "1");
      }
      response.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");
      await send(
        request,
        response,
        asset,
        asset.stale ? "no-store" : HARNESS_ICON_CACHE,
        !asset.stale,
      );
      return;
    }
    if (pathname === "/harness-icons/presentation.json") {
      const plugins = await sessions.catalog.list();
      await send(
        request,
        response,
        {
          contentType: "application/json",
          body: Buffer.from(JSON.stringify(harnessIconStyles(plugins))),
        },
        HARNESS_ICON_CACHE,
        true,
      );
      return;
    }
    if (pathname.startsWith("/harness-icons/")) {
      const id = decodeURIComponent(pathname.slice("/harness-icons/".length));
      await send(
        request,
        response,
        id === "codex" ? assets.dist("/codex.png") : await sessions.catalog.icon(id),
        HARNESS_ICON_CACHE,
        true,
      );
      return;
    }
    if (pluginRuntime !== undefined && (auth === undefined || requestAuth !== undefined)) {
      if (request.method !== "GET" && request.method !== "HEAD" && !trust.sameOrigin(request)) {
        response.writeHead(403).end("cross-origin request rejected");
        return;
      }
      if (await pluginRuntime.handle(request, response)) return;
    }
    await send(
      request,
      response,
      assets.dist(pathname),
      pathname.startsWith("/assets/") || pathname.startsWith("/preview/")
        ? IMMUTABLE_CACHE
        : undefined,
      pathname === "/sw.js" ||
        pathname === "/manifest.webmanifest" ||
        pathname === "/codexhost-settings.js",
    );
  })().catch((error: unknown) => {
    console.error("[http] request failed", error);
    if (!response.headersSent) response.writeHead(500).end("internal error");
    else response.destroy();
  });
});

const relay = new RemoteRelay(data, accessTokens !== undefined, server, trust, undefined, {
  localPort: () => listeningPort,
  appVersion: SERVER_VERSION,
  peerId: localPeerNodeId,
  accessTokens,
});
registerRelayRpc(rpc, accessTokens, relay);
if (background) registerRelayPairRpc(rpc, accessTokens, relay);
if (serviceOptions.relayEnabled) relay.start();

const wss = createBrowserWebSocketServer();
const sidebarBrowser = new SidebarBrowser({
  profileDirectory: join(dataRoot, "sidebar-browser"),
  ...(auth === undefined
    ? {}
    : { direct: new SidebarBrowserDirect(data, connections, directIceServers) }),
});
server.on("upgrade", (request, socket, head) => {
  const path = (request.url ?? "").split("?")[0];
  if (!trust.admitsPeer(request)) {
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  if (!trust.sameOrigin(request)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return;
  }
  if (path === SIDEBAR_BROWSER_PATH) {
    sidebarBrowser.upgrade(request, socket, head, trust, auth);
    return;
  }
  if (path === PEER_PORT_FORWARD_PATH) {
    peerPortForwardServer.upgrade(request, socket, head, auth);
    return;
  }
  const upgradeCredential = auth?.admitUpgrade(request, socket);
  if (auth !== undefined && upgradeCredential === undefined) return;
  const upgradeLocal =
    auth === undefined
      ? isLocalConnection(request)
      : upgradeCredential === LOCAL_CREDENTIAL && isLocalConnection(request);
  if (path === "/api/remote.mux") {
    webTelemetry.observeAuthenticatedUpgrade(request, trust, relay.access.kind);
    wss.handleUpgrade(request, socket, head, (ws) =>
      streams.attach(ws, trust.isRelay(request), upgradeLocal),
    );
  } else if (path === "/api/peer/v1/terminals/mux") {
    if (upgradeCredential === undefined) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const peerTerminalsEnabled =
      Boolean(dsh) && process.env.CODEXHOST_DISABLE_PEER_TERMINALS !== "1";
    if (!peerTerminalsEnabled || !dsh) {
      socket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) =>
      attachPeerTerminalsMux(ws, {
        enabled: true,
        dsh,
        resolveTerminalWorkspaceRoot: (scopeId, signal) =>
          ensureLocalTerminalWorkspaceRoot(scopeId, signal),
      }),
    );
  } else {
    void (pluginRuntime?.upgrade(request, socket, head) ?? Promise.resolve(false))
      .then((handled) => {
        if (!handled) socket.destroy();
      })
      .catch((error: unknown) => {
        console.warn("[extensions] upgrade failed", error);
        socket.destroy();
      });
  }
});

const activeSockets = new Set<Socket>();
server.on("connection", (socket) => {
  activeSockets.add(socket);
  socket.once("close", () => activeSockets.delete(socket));
});
const listener = new HotSwapListener(server);
const switchLanHost = async (targetHost: string): Promise<LanHostSwitchOutcome> => {
  const result = await listener.switchHost(targetHost);
  if (result.status === "switched" || result.status === "unchanged") {
    listenHost = result.host;
    values.host = result.host;
    syncTailscaleAddressRefresh(listenHost);
    const revokeRemoteSockets =
      result.status === "switched" &&
      isLoopbackHost(result.host) &&
      !isLoopbackHost(result.previousHost)
        ? () => {
            for (const socket of activeSockets) {
              if (trust.isDirectRemoteSocket(socket)) socket.destroy();
            }
          }
        : undefined;
    return {
      status: "applied",
      ...(revokeRemoteSockets === undefined ? {} : { afterResponse: revokeRemoteSockets }),
    };
  }
  if (result.status === "rolled-back") {
    listenHost = result.host;
    values.host = result.host;
    syncTailscaleAddressRefresh(listenHost);
    if (process.platform === "win32" && isBindConflictError(result.error)) {
      return { status: "restart-required" };
    }
    return {
      status: "rolled-back",
      message:
        result.error.code === "EADDRINUSE"
          ? `Web port ${String(result.port)} is already in use on ${targetHost}`
          : result.error.message,
    };
  }
  listenHost = result.host;
  values.host = result.host;
  syncTailscaleAddressRefresh(listenHost);
  if (process.platform === "win32" && isBindConflictError(result.error)) {
    return { status: "restart-required" };
  }
  const bindReason =
    result.error.code === "EADDRINUSE"
      ? `Web port ${String(result.port)} is already in use on ${targetHost}`
      : result.error.message;
  return {
    status: "failed",
    message: `${bindReason}; failed to restore listener on ${result.host}: ${result.rollbackError.message}`,
  };
};
registerBackgroundControls(rpc, accessTokens, {
  background: background !== undefined,
  data,
  launcher,
  npmEntrypoint,
  shutdown,
  currentLanHost: () => listenHost,
  switchLanHost,
});

let stopTailscaleRefresh: () => void = () => undefined;
let shuttingDown: Promise<void> | undefined;
function shutdown(exitCode = 0): Promise<void> {
  return (shuttingDown ??= (async () => {
    try {
      stopTailscaleAddressRefresh?.();
      stopTailscaleRefresh();
      stopEpoch?.();
      stopHarnessAccountsChanged?.();
      stopStateVectorRealtime?.();
      streams.close();
      webTelemetry.close();
      await peerDelegationBridge?.close();
      peerPortForwardClient.close();
      peerPortForwardServer.close();
      peerManager.close();
      relay.close();
      shellReload?.close();
      accessTokens?.close();
      listener.close();
      desktopScreenshots.close();
      await sidebarBrowser.close();
      await dsh?.close();
      await extensions.cleanup(true);
      pushNotifications?.close();
      stopWatchSets?.();
      relatedThreads.close();
      await sessions.close();
      sharedWorkspaceSearchCache.close();
      remoteTerminals.close();
      remoteSessions.close();
      await preferences?.close();
      roles.close();
      groups.close();
      displaySettings.close();
    } catch (error) {
      console.error("[web] shutdown failed", error);
      exitCode ||= 1;
    } finally {
      process.exit(exitCode);
    }
  })());
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

let bound: ListenWithPortFallbackResult;
const requestedPort = Number(values.port);
const serviceConfigPath = data.path("service.json");
const listenMode = background ? "background" : "foreground";
try {
  bound = await listenWithPortFallback(listener, {
    port: requestedPort,
    host: listenHost,
    explicitPort,
  });
} catch (error) {
  const errno = error as NodeJS.ErrnoException;
  if (background || errno?.code === "EACCES") {
    console.error(
      formatWebListenError(error, {
        port: requestedPort,
        host: listenHost,
        mode: listenMode,
        serviceConfigPath,
      }),
    );
    process.exit(1);
  }
  throw error;
}
if (bound.fallbackFrom !== undefined) {
  console.warn(
    formatPortFallbackNotice({
      requestedPort: bound.fallbackFrom.port,
      boundPort: bound.port,
      host: bound.host,
      code: bound.fallbackFrom.code,
      mode: listenMode,
      serviceConfigPath,
    }),
  );
}
const { port, host } = bound;
listeningPort = port;
listenHost = host;
values.host = host;
const wildcard = isWildcardHost(host);
// The local token works only on a local address, so a specific interface's link carries none.
const local = wildcard || isLoopbackHost(host);
const query = accessTokens !== undefined && local ? `?token=${accessTokens.localToken}` : "";
const urlHost = wildcard ? "127.0.0.1" : host.includes(":") ? `[${host}]` : host;
const localUrl = `http://${urlHost}:${String(port)}/${query}`;
if (background) {
  const readyFile = values["ready-file"];
  if (readyFile !== undefined) {
    new DataDir(dirname(readyFile)).writeJson(
      basename(readyFile),
      {
        address: localUrl.split("?")[0],
        loginUrl: localUrl,
      },
      { mode: 0o600 },
    );
  }
}
console.log(`codexhost web: ${localUrl}`);
const initialAccess = accessTokens !== undefined && local ? await readNetworkAccess() : undefined;
const urls = reachableNetworkUrls(
  initialAccess !== undefined
    ? initialAccess.networkUrls
    : [
        ...publicUrls,
        ...networkAccessUrls(host, port, undefined, new Set(await tailscaleAddresses())),
      ],
);
if (accessTokens !== undefined && local) {
  stopTailscaleRefresh = startTailscaleTrustRefresh({
    port,
    ...(tailscaleRefreshMs !== undefined ? { intervalMs: tailscaleRefreshMs } : {}),
    onTrustLoopback: (trusted) => {
      trust.trustLoopback = trusted;
    },
  });
}
const printStartup = (qrCode?: string) =>
  console.log(
    formatWebStartup({
      networkUrls: urls,
      ...(qrCode === undefined ? {} : { qrCode }),
      ...(accessTokens !== undefined && !local ? { localManagementUnavailable: true } : {}),
    }),
  );
if (devWebUi !== undefined) console.log(`  dev Web UI: ${devWebUi} (rebuilt bundles reload live)`);
const preferred = urls[0];
if (preferred !== undefined && process.stdout.isTTY) {
  qrcode.generate(preferred.url, { small: true }, printStartup);
} else {
  printStartup();
}
// Warm Harness inspection so the first composer render already has models.
if (values["import-recent"] !== undefined) {
  void sessions.importRecent(Number(values["import-recent"])).then((count) => {
    if (count > 0) console.log(`  imported ${String(count)} native session(s)`);
  });
}
// Shared mode asks the canonical owner; even inspection must not construct a
// second set of Adapters inside the Web gateway.
void sessions.catalog.models().catch((error: unknown) => {
  console.log(`  catalog unavailable: ${error instanceof Error ? error.message : String(error)}`);
});
