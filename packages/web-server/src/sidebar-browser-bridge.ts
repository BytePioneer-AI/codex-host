/**
 * Loopback-only authenticated HTTP bridge exposing Hub `SidebarBrowser` collaborative commands
 * to Host Runtime, plus Web RPC/Event wiring for sidebar chrome and chat takeover controls.
 */

import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import {
  REMOTE_PEER_HOST_ID_PREFIX,
  SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE,
  SIDEBAR_BROWSER_BRIDGE_DIR,
  SIDEBAR_BROWSER_BRIDGE_ROUTE,
  SIDEBAR_BROWSER_BRIDGE_VERSION,
  formatBrowserHandbackNotice,
  sidebarBrowserBridgeDescriptorSchema,
  sidebarBrowserBridgeRequestSchema,
  type SidebarBrowserBridgeDescriptor,
  type SidebarBrowserBridgeResponse,
} from "@codexhost/shared-contracts";
import {
  SIDEBAR_BROWSER_COLLAB_CHANGED_EVENT,
  SIDEBAR_BROWSER_COLLAB_LIST_METHOD,
  SIDEBAR_BROWSER_CONTROL_METHOD,
} from "@codexhost/shared-contracts/sidebar-browser";

import { peerBrowserCommands } from "./peer-browser-command.ts";
import { remoteSessionId, remoteSessionIdentity } from "./remote-session-helpers.ts";
import type { ChHostClient } from "./ch-host-client.ts";

import {
  serveSidebarBrowserForward,
  type PeerPortForwardClient,
  type PeerPortForwardEndpoint,
} from "./peer-port-forward-client.ts";
import type { RequestAuth } from "./auth.ts";
import type { RequestTrust } from "./request-trust.ts";
import { ChromeExtensionBridge } from "./chrome-extension-bridge.ts";
import { SidebarBrowserCollabController } from "./sidebar-browser-collab.ts";
import { serveSidebarBrowserCookies } from "./sidebar-browser-cookies.ts";
import { SidebarBrowserDirect, sidebarDirectStunUrls } from "./sidebar-browser-direct.ts";
import { serveSidebarBrowserDownload } from "./sidebar-browser-downloads.ts";
import { SidebarBrowser } from "./sidebar-browser.ts";
import type { BrowserHandbackResumePayload } from "./sidebar-browser-tab.ts";
import { RpcError, type EventHub, type RpcRegistry } from "./transport.ts";

const MAX_BRIDGE_BODY_BYTES = 2 * 1024 * 1024;
const MAX_BRIDGE_DESCRIPTOR_BYTES = 4096;

export interface SidebarBrowserBridge {
  readonly descriptorPath: string;
  readonly descriptor: SidebarBrowserBridgeDescriptor;
  readonly port: number;
  close(): Promise<void>;
}

export interface SidebarBrowserBridgeOptions {
  readonly controller: SidebarBrowserCollabController;
  readonly localAvailable?: () => Promise<boolean>;
  readonly dataDirectory: string;
  readonly isProcessAlive?: ((pid: number) => boolean) | undefined;
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.destroyed || response.writableEnded || response.headersSent) return;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

function isAuthorized(request: IncomingMessage, token: string): boolean {
  if ("origin" in request.headers) return false;
  const header = request.headers.authorization;
  if (!header?.startsWith("Bearer ")) return false;
  const presented = Buffer.from(header.slice("Bearer ".length));
  const expected = Buffer.from(token);
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

async function readBridgeBody(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<string | undefined> {
  const contentLength = Number(request.headers["content-length"]);
  if (Number.isFinite(contentLength) && contentLength > MAX_BRIDGE_BODY_BYTES) {
    sendJson(response, 413, {
      ok: false,
      error: { code: "INVALID_ARGUMENT", message: "Bridge request body is too large" },
    } satisfies SidebarBrowserBridgeResponse);
    request.resume();
    return undefined;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.byteLength;
    if (total > MAX_BRIDGE_BODY_BYTES) {
      sendJson(response, 413, {
        ok: false,
        error: { code: "INVALID_ARGUMENT", message: "Bridge request body is too large" },
      } satisfies SidebarBrowserBridgeResponse);
      request.resume();
      return undefined;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function defaultIsProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function writeAtomicJsonFile(filePath: string, payload: string): Promise<void> {
  const temporary = `${filePath}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, payload, { flag: "wx", mode: 0o600 });
    await rename(temporary, filePath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function readOwnedBridgeDescriptorFile(
  filePath: string,
): Promise<SidebarBrowserBridgeDescriptor | undefined> {
  let handle;
  try {
    handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_BRIDGE_DESCRIPTOR_BYTES) {
      return undefined;
    }
    if (process.platform !== "win32" && typeof process.getuid === "function") {
      if (info.uid !== process.getuid() || (info.mode & 0o077) !== 0) {
        return undefined;
      }
    }
    const raw = await handle.readFile({ encoding: "utf8" });
    const parsed = sidebarBrowserBridgeDescriptorSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function collectLiveBridgeDescriptors(
  bridgeDir: string,
  options: {
    readonly isProcessAlive: (pid: number) => boolean;
    readonly excludeInstanceId?: string | undefined;
    readonly pruneDead?: boolean | undefined;
  },
): Promise<SidebarBrowserBridgeDescriptor[]> {
  let names: string[];
  try {
    names = await readdir(bridgeDir);
  } catch {
    return [];
  }
  const candidates = names.filter((name) => name.startsWith("bridge-") && name.endsWith(".json"));
  const live: SidebarBrowserBridgeDescriptor[] = [];
  await Promise.all(
    candidates.map(async (name) => {
      const filePath = join(bridgeDir, name);
      const parsed = await readOwnedBridgeDescriptorFile(filePath);
      if (!parsed) return;
      if (!options.isProcessAlive(parsed.pid)) {
        if (options.pruneDead) {
          await rm(filePath, { force: true }).catch(() => undefined);
        }
        return;
      }
      if (parsed.instanceId === options.excludeInstanceId) return;
      live.push(parsed);
    }),
  );
  live.sort((left, right) => right.startedAt - left.startedAt);
  return live;
}

async function reconcileLegacyDescriptor(
  bridgeDir: string,
  legacyDescriptorPath: string,
  closingInstanceId: string,
  isProcessAlive: (pid: number) => boolean,
): Promise<void> {
  const current = await readOwnedBridgeDescriptorFile(legacyDescriptorPath);
  if (
    current !== undefined &&
    current.instanceId !== closingInstanceId &&
    isProcessAlive(current.pid)
  ) {
    return;
  }
  const survivors = await collectLiveBridgeDescriptors(bridgeDir, {
    isProcessAlive,
    excludeInstanceId: closingInstanceId,
    pruneDead: true,
  });
  const replacement = survivors[0];
  if (replacement !== undefined) {
    await writeAtomicJsonFile(legacyDescriptorPath, JSON.stringify(replacement)).catch(
      () => undefined,
    );
    return;
  }
  if (current !== undefined) {
    await rm(legacyDescriptorPath, { force: true }).catch(() => undefined);
  }
}

export async function startSidebarBrowserBridge(
  options: SidebarBrowserBridgeOptions,
): Promise<SidebarBrowserBridge> {
  const token = randomBytes(32).toString("hex");
  const instanceId = randomUUID();

  const server = createServer((request, response) => {
    void (async () => {
      if (!isAuthorized(request, token)) {
        sendJson(response, 401, {
          ok: false,
          error: {
            code: "INVALID_ARGUMENT",
            message: "Unauthorized sidebar browser bridge request",
          },
        });
        request.resume();
        return;
      }
      const pathname = (request.url ?? "/").split("?")[0];
      if (request.method !== "POST" || pathname !== SIDEBAR_BROWSER_BRIDGE_ROUTE) {
        sendJson(response, 404, {
          ok: false,
          error: { code: "INVALID_ARGUMENT", message: "Unknown sidebar browser bridge route" },
        });
        request.resume();
        return;
      }

      const rawBody = await readBridgeBody(request, response);
      if (rawBody === undefined) return;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        sendJson(response, 400, {
          ok: false,
          error: { code: "INVALID_ARGUMENT", message: "Bridge request body must be valid JSON" },
        });
        return;
      }
      const parsedReq = sidebarBrowserBridgeRequestSchema.safeParse(parsedJson);
      if (!parsedReq.success) {
        sendJson(response, 400, {
          ok: false,
          error: {
            code: "INVALID_ARGUMENT",
            message: parsedReq.error.issues[0]?.message ?? "Invalid sidebar browser bridge request",
          },
        });
        return;
      }

      const abortController = new AbortController();
      const abortOnClose = () => {
        if (!response.writableEnded && !abortController.signal.aborted) {
          abortController.abort(new Error("Bridge caller disconnected"));
        }
      };
      request.once("aborted", abortOnClose);
      response.once("close", abortOnClose);

      try {
        if (options.localAvailable && !(await options.localAvailable())) {
          sendJson(response, 404, {
            ok: false,
            error: { code: "SIDEBAR_BROWSER_UNAVAILABLE", message: "Local browser unavailable" },
          });
          return;
        }
        const reply = await options.controller.execute(parsedReq.data, abortController.signal);
        if (!response.writableEnded) {
          sendJson(response, 200, reply);
        }
      } finally {
        request.off("aborted", abortOnClose);
        response.off("close", abortOnClose);
      }
    })().catch((error: unknown) => {
      console.error("[sidebar-browser-bridge] request failed:", error);
      sendJson(response, 500, {
        ok: false,
        error: {
          code: "ACTION_FAILED",
          message: error instanceof Error ? error.message : "Sidebar browser bridge error",
        },
      });
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", rejectListen);
      resolveListen();
    });
  });

  const address = server.address() as AddressInfo;
  const descriptor: SidebarBrowserBridgeDescriptor = {
    version: SIDEBAR_BROWSER_BRIDGE_VERSION,
    instanceId,
    pid: process.pid,
    endpoint: `http://127.0.0.1:${address.port}`,
    token,
    startedAt: Date.now(),
  };

  const alive = options.isProcessAlive ?? defaultIsProcessAlive;
  const bridgeDir = join(options.dataDirectory, SIDEBAR_BROWSER_BRIDGE_DIR);
  const descriptorPath = join(bridgeDir, `bridge-${process.pid}-${instanceId}.json`);
  const legacyDescriptorPath = join(options.dataDirectory, SIDEBAR_BROWSER_BRIDGE_DESCRIPTOR_FILE);
  const serialized = JSON.stringify(descriptor);
  try {
    await mkdir(bridgeDir, { recursive: true, mode: 0o700 });
    await collectLiveBridgeDescriptors(bridgeDir, { isProcessAlive: alive, pruneDead: true });
    await writeAtomicJsonFile(descriptorPath, serialized);
    await writeAtomicJsonFile(legacyDescriptorPath, serialized);
  } catch (error) {
    server.closeAllConnections();
    server.close();
    await rm(descriptorPath, { force: true }).catch(() => undefined);
    throw error;
  }

  let closing: Promise<void> | undefined;
  return {
    descriptorPath,
    descriptor,
    port: address.port,
    close(): Promise<void> {
      return (closing ??= (async () => {
        const closed = new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
          server.closeAllConnections();
        });
        await rm(descriptorPath, { force: true });
        await reconcileLegacyDescriptor(
          bridgeDir,
          legacyDescriptorPath,
          descriptor.instanceId,
          alive,
        );
        await closed;
      })());
    },
  };
}

export type SidebarBrowserRpcErrorFactory = (
  code: string,
  message: string,
  details?: object,
) => Error;

function defaultRpcError(code: string, message: string, details: object = {}): Error {
  return Object.assign(new Error(message), { code, details });
}

/** Register collaborative sidebar browser RPC handlers and real-time EventHub broadcasts. */
export function registerSidebarBrowserCollabRpc(
  rpc: Pick<RpcRegistry, "register">,
  events: Pick<EventHub, "emit">,
  sidebarBrowser: SidebarBrowser,
  createRpcError: SidebarBrowserRpcErrorFactory = defaultRpcError,
): () => void {
  rpc.register(SIDEBAR_BROWSER_COLLAB_LIST_METHOD, () => ({
    tabs: sidebarBrowser.listCollabTabSummaries(),
  }));
  rpc.register(SIDEBAR_BROWSER_CONTROL_METHOD, (args) => {
    const tabKey = typeof args.tabKey === "string" ? args.tabKey : undefined;
    const action =
      args.action === "takeover" || args.action === "handback" || args.action === "dismiss"
        ? args.action
        : undefined;
    if (tabKey === undefined || action === undefined) {
      throw createRpcError(
        "gateway/invalid",
        "Expected { tabKey: string, action: 'takeover' | 'handback' | 'dismiss' }",
      );
    }
    const controlState = sidebarBrowser.controlTab(tabKey, action);
    if (controlState === undefined) {
      throw createRpcError("gateway/not-found", `Browser tab "${tabKey}" was not found`, {
        tabKey,
      });
    }
    return {
      tabKey,
      controlState,
      tabs: sidebarBrowser.listCollabTabSummaries(),
    };
  });
  return sidebarBrowser.onCollabChanged((tabs) => {
    events.emit(SIDEBAR_BROWSER_COLLAB_CHANGED_EVENT, { tabs });
  });
}

export type SidebarBrowserRealtimeSource = Pick<NonNullable<ChHostClient["realtime"]>, "subscribe">;

const THREAD_CLOSED_METHODS = new Set(["thread/closed", "thread/deleted", "thread/archived"]);

/**
 * Subscribe to Host realtime turn lifecycle events:
 * - `turn/started`: implicitly release `user_control` / `awaiting_user` on tabs bound to that
 *   thread without triggering a resume wake-up while keeping `needsFreshSnapshot = true`;
 * - `thread/closed` / `thread/deleted` / `thread/archived`: settle holds and invalidate any
 *   `awaiting_user` state and pending resume tokens;
 * - `turn/completed`: settle inter-command thinking holds only (preserving `awaiting_user`).
 */
export function subscribeSidebarBrowserTurnSettlement(
  realtime: SidebarBrowserRealtimeSource | undefined,
  browser: SidebarBrowser,
  hostId?: string,
): () => void {
  if (realtime === undefined) return () => undefined;
  return realtime.subscribe((event) => {
    if (
      event.type !== "changed" &&
      event.type !== "item-delta" &&
      event.type !== "group-turn-notification"
    )
      return;
    const id = hostId ? remoteSessionId(hostId, event.threadId) : event.threadId;
    if (event.type === "group-turn-notification") browser.notifyThreadTurnSettled(id);
    else if (event.type === "item-delta") browser.notifyThreadActivity(id);
    else if (event.method === "turn/started") browser.notifyThreadTurnStarted(id);
    else if (THREAD_CLOSED_METHODS.has(event.method)) browser.notifyThreadClosed(id);
    else if (event.method === "turn/completed" || event.completedTurn !== undefined)
      browser.notifyThreadTurnSettled(id);
    else browser.notifyThreadActivity(id);
  });
}

export interface SidebarBrowserResumeHost {
  request<T = unknown>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<T>;
}

/** Build the default handback wake-up handler routing to local or remote-peer Host `turn/start`. */
export function createSidebarBrowserHandbackResume(options: {
  readonly localHost: SidebarBrowserResumeHost;
  readonly peerHost?: (hostId: string) => SidebarBrowserResumeHost | undefined;
}): (payload: BrowserHandbackResumePayload) => Promise<void> {
  return async (payload) => {
    if (!payload.threadId || payload.threadId.startsWith("client:")) return;
    const isRemote = payload.originHostId?.startsWith(REMOTE_PEER_HOST_ID_PREFIX) === true;
    const host =
      isRemote && payload.originHostId !== undefined
        ? options.peerHost?.(payload.originHostId)
        : options.localHost;
    if (host === undefined) {
      console.warn(
        `[sidebar-browser] handback resume skipped: host unavailable for thread=${payload.threadId}`,
      );
      return;
    }
    const text = formatBrowserHandbackNotice({
      tabKey: payload.tabKey,
      ...(payload.url === undefined ? {} : { url: payload.url }),
      ...(payload.reason === undefined ? {} : { reason: payload.reason }),
    });
    try {
      const identity = isRemote ? remoteSessionIdentity(payload.threadId) : undefined;
      if (identity && identity.hostId !== payload.originHostId) return;
      await host.request("turn/start", {
        threadId: identity?.threadId ?? payload.threadId,
        input: [{ type: "text", text, text_elements: [] }],
        delivery: "queue",
        clientUserMessageId: randomUUID(),
      });
    } catch (error) {
      console.warn(
        `[sidebar-browser] handback resume delivery failed for thread=${payload.threadId}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  };
}

export interface SidebarBrowserStackOptions {
  readonly profileDirectory: string;
  readonly dataDirectory: string;
  readonly direct?: SidebarBrowserDirect;
  readonly rpc: Pick<RpcRegistry, "register">;
  readonly events: Pick<EventHub, "emit">;
  readonly createRpcError?: SidebarBrowserRpcErrorFactory;
  readonly forwardClient: PeerPortForwardClient;
  readonly getPeerClient: (hostId: string) => PeerPortForwardEndpoint | undefined;
  readonly resolveDraftHostId?: (id: string) => string | undefined;
  /** Defer publishing `sidebar-browser-bridge.json` until `startBridge()` is explicitly called. */
  readonly deferBridgeStart?: boolean | undefined;
  /** Optional Host realtime stream used to settle thinking holds when a thread turn finishes. */
  readonly realtime?: SidebarBrowserRealtimeSource | undefined;
  /** Optional wake-up callback invoked once when a handback consumes a resume token. */
  readonly onHandbackResume?:
    ((payload: BrowserHandbackResumePayload) => Promise<void> | void) | undefined;
  /** Optional helper queuing a user-initiated message into a session (e.g. "Use local Chrome"). */
  readonly onQueueSessionMessage?:
    | ((payload: { readonly sessionId: string; readonly text: string }) => Promise<boolean>)
    | undefined;
  /** Optional thinking hold duration override for deterministic tests. */
  readonly thinkingHoldMs?: number | undefined;
  /** Disable starting the local Chrome Extension Native Messaging bridge (e.g. unit tests). */
  readonly disableChromeExtension?: boolean | undefined;
  /** Resolved `codexhost` launcher executable used to locate packaged `libexec/` and `app/` resources. */
  readonly launcherExecutable?: string | undefined;
}

export interface SidebarBrowserStack {
  readonly browser: SidebarBrowser;
  readonly chromeExtension: ChromeExtensionBridge | undefined;
  readonly peerController: ReturnType<typeof peerBrowserCommands>;
  readonly controller: SidebarBrowserCollabController;
  readonly bridge: SidebarBrowserBridge | undefined;
  readonly bridgePort: number | undefined;
  startBridge(): Promise<number | undefined>;
  serveForward?(
    request: IncomingMessage,
    response: ServerResponse,
    isRelaySocket: boolean,
  ): Promise<void>;
  serveDownload?(
    request: IncomingMessage,
    response: ServerResponse,
    pathname: string,
    trust?: Pick<RequestTrust, "sameOrigin">,
  ): Promise<boolean>;
  serveCookies?(
    request: IncomingMessage,
    response: ServerResponse,
    trust: Pick<RequestTrust, "isRelay">,
    requestAuth: RequestAuth | undefined,
    hasAuth: boolean,
  ): Promise<void>;
  close(): Promise<void>;
}

export function createSidebarBrowserMainStack(
  dataRoot: string,
  dataDirectory: string,
  rpc: Pick<RpcRegistry, "register">,
  events: Pick<EventHub, "emit">,
  peerManager: {
    client(hostId: string): PeerPortForwardEndpoint | undefined;
    peerHost?(hostId: string): SidebarBrowserResumeHost | undefined;
  },
  forwardClient: PeerPortForwardClient,
  resolveDraftHostId: (id: string) => string | undefined,
  directConfig?: {
    readonly data: ConstructorParameters<typeof SidebarBrowserDirect>[0];
    readonly connections: ConstructorParameters<typeof SidebarBrowserDirect>[1];
  },
  extra?: {
    readonly deferBridgeStart?: boolean | undefined;
    readonly realtime?: SidebarBrowserRealtimeSource | undefined;
    readonly chHost?: SidebarBrowserResumeHost | undefined;
    readonly onHandbackResume?:
      ((payload: BrowserHandbackResumePayload) => Promise<void> | void) | undefined;
    readonly launcherExecutable?: string | undefined;
  },
): Promise<SidebarBrowserStack> {
  const direct = directConfig
    ? new SidebarBrowserDirect(
        directConfig.data,
        directConfig.connections,
        sidebarDirectStunUrls(process.env.CODEXHOST_WEB_STUN_URLS),
      )
    : undefined;
  const onHandbackResume =
    extra?.onHandbackResume ??
    (extra?.chHost === undefined
      ? undefined
      : createSidebarBrowserHandbackResume({
          localHost: extra.chHost,
          peerHost: (hostId) => peerManager.peerHost?.(hostId),
        }));
  const onQueueSessionMessage =
    extra?.chHost === undefined
      ? undefined
      : async (payload: {
          readonly sessionId: string;
          readonly text: string;
        }): Promise<boolean> => {
          const identity = remoteSessionIdentity(payload.sessionId);
          const host = identity ? peerManager.peerHost?.(identity.hostId) : extra.chHost;
          if (!host) return false;
          await host.request("turn/start", {
            threadId: identity?.threadId ?? payload.sessionId,
            input: [{ type: "text", text: payload.text, text_elements: [] }],
            delivery: "queue",
            clientUserMessageId: randomUUID(),
          });
          return true;
        };
  return createSidebarBrowserStack({
    profileDirectory: join(dataRoot, "sidebar-browser"),
    dataDirectory,
    rpc,
    events,
    createRpcError: (code, msg, details) => new RpcError(code, msg, details),
    forwardClient,
    getPeerClient: (hostId) => peerManager.client(hostId),
    resolveDraftHostId,
    ...(direct === undefined ? {} : { direct }),
    ...(extra?.deferBridgeStart === undefined ? {} : { deferBridgeStart: extra.deferBridgeStart }),
    ...(extra?.realtime === undefined ? {} : { realtime: extra.realtime }),
    ...(onHandbackResume === undefined ? {} : { onHandbackResume }),
    ...(onQueueSessionMessage === undefined ? {} : { onQueueSessionMessage }),
    ...(extra?.launcherExecutable === undefined
      ? {}
      : { launcherExecutable: extra.launcherExecutable }),
  });
}

/** Compose `SidebarBrowser`, its collab command controller, RPC/Event wiring, and loopback bridge. */
export async function createSidebarBrowserStack(
  options: SidebarBrowserStackOptions,
): Promise<SidebarBrowserStack> {
  const browser = new SidebarBrowser({
    profileDirectory: options.profileDirectory,
    peerForward: options.forwardClient,
    artifactsDirectory: join(options.dataDirectory, "browser-artifacts"),
    downloadsDirectory: join(options.dataDirectory, "browser-downloads"),
    ...(options.direct === undefined ? {} : { direct: options.direct }),
    ...(options.onHandbackResume === undefined
      ? {}
      : { onHandbackResume: options.onHandbackResume }),
    ...(options.thinkingHoldMs === undefined ? {} : { thinkingHoldMs: options.thinkingHoldMs }),
  });
  let chromeExtension: ChromeExtensionBridge | undefined;
  if (options.disableChromeExtension !== true) {
    const isTestProcess =
      Boolean(process.env.NODE_TEST_CONTEXT) ||
      Boolean(process.env.VITEST) ||
      process.env.NODE_ENV === "test";
    const ext = new ChromeExtensionBridge({
      dataDirectory: options.dataDirectory,
      browser,
      rpc: options.rpc,
      events: options.events,
      autoRegisterNativeHost: !isTestProcess,
      ...(options.launcherExecutable === undefined
        ? {}
        : { launcherExecutable: options.launcherExecutable }),
      ...(options.onQueueSessionMessage
        ? { onQueueSessionMessage: options.onQueueSessionMessage }
        : {}),
    });
    try {
      await ext.start();
      chromeExtension = ext;
    } catch (error) {
      console.warn(
        "[chrome-extension] bridge unavailable:",
        error instanceof Error ? error.message : String(error),
      );
      await ext.close().catch(() => undefined);
    }
  }
  const controller = new SidebarBrowserCollabController({
    browser,
    forwardClient: options.forwardClient,
    getPeerClient: options.getPeerClient,
    ...(chromeExtension
      ? {
          openExternalTab: (opts) => chromeExtension.openExternalTab(opts),
          reattachExternalTab: (tabKey) => chromeExtension.reattachExternalTab(tabKey),
          closeExternalTab: (tabKey) => chromeExtension.closeExternalTab(tabKey),
          getChromeExtensionSummary: () => {
            const snap = chromeExtension.status();
            return {
              connected: snap.instances.length > 0,
              sharedTabs: snap.sharedTabs,
            };
          },
        }
      : {}),
  });
  const stopEvents = registerSidebarBrowserCollabRpc(
    options.rpc,
    options.events,
    browser,
    options.createRpcError,
  );
  const stopTurnSettlement = subscribeSidebarBrowserTurnSettlement(options.realtime, browser);

  let bridge: SidebarBrowserBridge | undefined;
  let bridgeStart: Promise<number | undefined> | undefined;
  let closed = false;

  const startBridge = (): Promise<number | undefined> => {
    if (closed) return Promise.resolve(undefined);
    if (bridge !== undefined) return Promise.resolve(bridge.port);
    return (bridgeStart ??= startSidebarBrowserBridge({
      controller,
      localAvailable: async () =>
        (chromeExtension?.hasConnectedExtension() ?? false) || (await browser.available()),
      dataDirectory: options.dataDirectory,
    })
      .then(async (started) => {
        if (closed) {
          await started.close();
          return undefined;
        }
        bridge = started;
        return started.port;
      })
      .catch((error: unknown) => {
        console.warn(
          "[sidebar-browser] bridge unavailable:",
          error instanceof Error ? error.message : String(error),
        );
        bridgeStart = undefined;
        return undefined;
      }));
  };

  if (options.deferBridgeStart !== true) {
    await startBridge();
  }

  return {
    browser,
    chromeExtension,
    peerController: peerBrowserCommands(browser, {
      forwardClient: options.forwardClient,
      getPeerClient: options.getPeerClient,
    }),
    controller,
    get bridge() {
      return bridge;
    },
    get bridgePort() {
      return bridge?.port;
    },
    startBridge,
    serveForward: (request, response, isRelaySocket) =>
      serveSidebarBrowserForward(request, response, {
        resolveDraftHostId: options.resolveDraftHostId ?? (() => undefined),
        getPeerClient: options.getPeerClient,
        forwardClient: options.forwardClient,
        isRelaySocket,
      }),
    serveDownload: (request, response, pathname, trust) =>
      serveSidebarBrowserDownload(browser.downloads, request, response, pathname, trust),
    serveCookies: (request, response, trust, requestAuth, hasAuth) =>
      serveSidebarBrowserCookies(browser, request, response, trust, requestAuth, hasAuth),
    async close(): Promise<void> {
      closed = true;
      stopTurnSettlement();
      stopEvents();
      await bridgeStart?.catch(() => undefined);
      await bridge?.close();
      await chromeExtension?.close();
      await browser.close();
    },
  };
}
