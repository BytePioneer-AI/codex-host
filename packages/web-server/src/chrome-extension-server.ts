/**
 * Local IPC server for Chrome Extension Native Messaging connections.
 *
 * Accepts connections from `codexhost-chrome-host` over a Unix domain socket on macOS/Linux
 * or an authenticated loopback TCP socket on Windows, reassembles chunked messages, tracks
 * multi-profile browser instances, and runs 15s liveness heartbeats.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, lstat, mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import {
  createConnection,
  createServer,
  type AddressInfo,
  type Server,
  type Socket,
} from "node:net";
import { dirname } from "node:path";
import type { ChromeExtensionSharedTabSummary } from "@codexhost/shared-contracts/chrome-extension-browser";
import { formatChromeExtensionTabKey } from "@codexhost/shared-contracts/chrome-extension-browser";

import {
  ExtensionChunkReassembler,
  NativeFrameDecoder,
  encodeExtensionFrames,
  packNativeFrame,
} from "./chrome-extension-framing.ts";
import {
  chromeExtensionConnectFilePath,
  chromeExtensionUnixSocketPath,
} from "./chrome-extension-native-host.ts";

const CONNECT_FILE_HEADER = "codexhost-chrome-host 1";
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_MISSED_HEARTBEATS = 2;
const DEFAULT_REQUEST_TIMEOUT_MS = 20_000;

export interface ChromeExtensionTabInfo {
  readonly tabId: number;
  readonly url: string;
  readonly title: string;
  readonly attached: boolean;
  readonly inGroup: boolean;
  readonly active: boolean;
  readonly cdpTargetId?: string | undefined;
}

export interface ChromeExtensionHelloPayload {
  readonly instanceId: string;
  readonly browserId: string;
  readonly browserName: string;
  readonly browserVersion: string;
  readonly userAgent: string;
  readonly profileName: string;
  readonly extensionVersion: string;
  readonly extensionId: string;
  readonly hostPid: number | null;
  readonly sharedTabs: readonly ChromeExtensionTabInfo[];
}

export interface ChromeExtensionServerEvents {
  readonly onConnect?: (conn: ChromeExtensionConnection) => void;
  readonly onDisconnect?: (conn: ChromeExtensionConnection, reason: string) => void;
  readonly onSharedTabsChanged?: (conn: ChromeExtensionConnection) => void;
  readonly onTabUpdated?: (conn: ChromeExtensionConnection, tab: ChromeExtensionTabInfo) => void;
  readonly onTabRemoved?: (conn: ChromeExtensionConnection, tabId: number) => void;
  readonly onCdpEvent?: (
    conn: ChromeExtensionConnection,
    tabId: number,
    method: string,
    params: Record<string, unknown> | undefined,
    childSessionId?: string,
  ) => void;
  readonly onDebuggerDetached?: (
    conn: ChromeExtensionConnection,
    tabId: number,
    reason: string,
  ) => void;
  readonly onUserAction?: (
    conn: ChromeExtensionConnection,
    action: string,
    payload: Record<string, unknown>,
  ) => void;
}

export interface ChromeExtensionServerOptions {
  readonly dataDirectory: string;
  readonly mode?: "unix" | "tcp" | undefined;
  readonly socketPath?: string | undefined;
  readonly connectFilePath?: string | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly heartbeatTimeoutMs?: number | undefined;
  readonly events?: ChromeExtensionServerEvents | undefined;
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface PendingPing {
  readonly resolve: (latencyMs: number) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly startedAt: number;
}

export class ChromeExtensionConnection {
  readonly instanceId: string;
  readonly browserId: string;
  readonly browserName: string;
  readonly browserVersion: string;
  readonly userAgent: string;
  readonly profileName: string;
  readonly extensionVersion: string;
  readonly extensionId: string;
  readonly hostPid: number | null;
  readonly connectedAt: number;

  lastInboundAt: number;
  lastPingLatencyMs: number | null = null;
  missedHeartbeats = 0;

  private readonly socket: Socket;
  private readonly sharedTabsMap = new Map<number, ChromeExtensionTabInfo>();
  private readonly pending = new Map<number, PendingRequest>();
  private readonly pingWaiters = new Map<number, PendingPing>();
  private nextId = 1;
  private lastPingTs = 0;
  private closed = false;

  constructor(socket: Socket, hello: ChromeExtensionHelloPayload) {
    const now = Date.now();
    this.socket = socket;
    this.instanceId = hello.instanceId;
    this.browserId = hello.browserId;
    this.browserName = hello.browserName;
    this.browserVersion = hello.browserVersion;
    this.userAgent = hello.userAgent;
    this.profileName = hello.profileName;
    this.extensionVersion = hello.extensionVersion;
    this.extensionId = hello.extensionId;
    this.hostPid = hello.hostPid;
    this.connectedAt = now;
    this.lastInboundAt = now;
    for (const tab of hello.sharedTabs) {
      this.sharedTabsMap.set(tab.tabId, tab);
    }
  }

  get alive(): boolean {
    return !this.closed && !this.socket.destroyed;
  }

  markInbound(now = Date.now()): void {
    this.lastInboundAt = now;
  }

  listSharedTabs(): ChromeExtensionTabInfo[] {
    return [...this.sharedTabsMap.values()];
  }

  listSharedTabSummaries(): ChromeExtensionSharedTabSummary[] {
    return [...this.sharedTabsMap.values()].map((tab) => ({
      tabKey: formatChromeExtensionTabKey(this.instanceId, tab.tabId),
      instanceId: this.instanceId,
      tabId: tab.tabId,
      url: tab.url,
      title: tab.title,
      attached: tab.attached,
      inGroup: tab.inGroup,
      active: tab.active,
    }));
  }

  getSharedTab(tabId: number): ChromeExtensionTabInfo | undefined {
    return this.sharedTabsMap.get(tabId);
  }

  replaceSharedTabs(tabs: readonly ChromeExtensionTabInfo[]): void {
    this.sharedTabsMap.clear();
    for (const tab of tabs) this.sharedTabsMap.set(tab.tabId, tab);
  }

  upsertSharedTab(tab: ChromeExtensionTabInfo): void {
    this.sharedTabsMap.set(tab.tabId, tab);
  }

  removeSharedTab(tabId: number): boolean {
    return this.sharedTabsMap.delete(tabId);
  }

  setTabAttached(tabId: number, attached: boolean, cdpTargetId?: string): void {
    const existing = this.sharedTabsMap.get(tabId);
    if (!existing) return;
    this.sharedTabsMap.set(tabId, {
      ...existing,
      attached,
      ...(cdpTargetId !== undefined ? { cdpTargetId } : {}),
    });
  }

  sendMessage(message: unknown): void {
    if (!this.alive) return;
    for (const frame of encodeExtensionFrames(message)) {
      this.socket.write(packNativeFrame(frame));
    }
  }

  request<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    if (!this.alive) {
      return Promise.reject(new Error("Chrome extension is disconnected."));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new Error(`Chrome extension request "${method}" timed out after ${String(timeoutMs)}ms.`),
        );
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      try {
        this.sendMessage({ type: "req", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  ping(timeoutMs = DEFAULT_HEARTBEAT_TIMEOUT_MS): Promise<number> {
    if (!this.alive) {
      return Promise.reject(new Error("Chrome extension is disconnected."));
    }
    const startedAt = Date.now();
    const ts = Math.max(startedAt, this.lastPingTs + 1);
    this.lastPingTs = ts;
    return new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pingWaiters.delete(ts);
        reject(new Error("Chrome extension ping timed out."));
      }, timeoutMs);
      timer.unref?.();
      this.pingWaiters.set(ts, { resolve, reject, timer, startedAt });
      try {
        this.sendMessage({ type: "ping", ts });
      } catch (error) {
        clearTimeout(timer);
        this.pingWaiters.delete(ts);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  sendStateSync(state: Record<string, unknown>): void {
    this.sendMessage({ type: "stateSync", state });
  }

  handleReply(id: number, ok: boolean, result: unknown, error?: string): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error ?? "Chrome extension request failed."));
  }

  handlePong(ts: number): void {
    const waiter = this.pingWaiters.get(ts);
    if (!waiter) return;
    this.pingWaiters.delete(ts);
    clearTimeout(waiter.timer);
    const latencyMs = Math.max(0, Date.now() - waiter.startedAt);
    this.lastPingLatencyMs = latencyMs;
    this.missedHeartbeats = 0;
    waiter.resolve(latencyMs);
  }

  close(reason = "Chrome extension connection closed"): void {
    if (this.closed) return;
    this.closed = true;
    const error = new Error(reason);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    this.pending.clear();
    for (const waiter of this.pingWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pingWaiters.clear();
    if (!this.socket.destroyed) this.socket.destroy();
  }
}

function sameSecret(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function browserDisplayName(browserId: string, fallback?: string): string {
  if (fallback && fallback.trim()) return fallback.trim();
  switch (browserId) {
    case "chrome":
      return "Google Chrome";
    case "chrome-beta":
      return "Google Chrome Beta";
    case "chrome-canary":
      return "Google Chrome Canary";
    case "chrome-dev":
      return "Google Chrome Dev";
    case "edge":
      return "Microsoft Edge";
    case "brave":
      return "Brave";
    case "arc":
      return "Arc";
    case "dia":
      return "Dia";
    case "vivaldi":
      return "Vivaldi";
    case "opera":
      return "Opera";
    case "chromium":
      return "Chromium";
    default:
      return "Chrome";
  }
}

function normalizeTabInfo(raw: unknown): ChromeExtensionTabInfo | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.tabId !== "number" || !Number.isSafeInteger(rec.tabId) || rec.tabId <= 0) {
    return undefined;
  }
  return {
    tabId: rec.tabId,
    url: typeof rec.url === "string" ? rec.url : "",
    title: typeof rec.title === "string" ? rec.title : "",
    attached: rec.attached === true,
    inGroup: rec.inGroup === true,
    active: rec.active === true,
    ...(typeof rec.cdpTargetId === "string" && rec.cdpTargetId.trim()
      ? { cdpTargetId: rec.cdpTargetId.trim() }
      : {}),
  };
}

export class ChromeExtensionServer {
  private readonly mode: "unix" | "tcp";
  private readonly socketPath: string;
  private readonly connectFilePath: string;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly events: ChromeExtensionServerEvents;

  private server: Server | null = null;
  private activeEndpoint: string | null = null;
  private ownsSocketPath = false;
  private writtenConnectContent: string | null = null;
  private tcpToken: string | null = null;
  private defaultInstanceId: string | null = null;

  private readonly connections = new Map<string, ChromeExtensionConnection>();
  private readonly heartbeats = new Map<ChromeExtensionConnection, ReturnType<typeof setTimeout>>();

  constructor(options: ChromeExtensionServerOptions) {
    this.mode = options.mode ?? (process.platform === "win32" ? "tcp" : "unix");
    this.socketPath = options.socketPath ?? chromeExtensionUnixSocketPath(options.dataDirectory);
    this.connectFilePath =
      options.connectFilePath ?? chromeExtensionConnectFilePath(options.dataDirectory);
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.events = options.events ?? {};
  }

  get listening(): boolean {
    return this.server !== null;
  }

  get ipcEndpoint(): string | null {
    return this.activeEndpoint;
  }

  listConnections(): ChromeExtensionConnection[] {
    return [...this.connections.values()].filter((conn) => conn.alive);
  }

  getConnection(instanceId: string): ChromeExtensionConnection | undefined {
    const conn = this.connections.get(instanceId);
    return conn?.alive ? conn : undefined;
  }

  getDefaultInstanceId(): string | null {
    if (this.defaultInstanceId && this.connections.get(this.defaultInstanceId)?.alive) {
      return this.defaultInstanceId;
    }
    return this.listConnections()[0]?.instanceId ?? null;
  }

  getDefaultConnection(): ChromeExtensionConnection | undefined {
    const id = this.getDefaultInstanceId();
    return id ? this.getConnection(id) : undefined;
  }

  setDefaultInstanceId(instanceId: string): boolean {
    if (!this.connections.get(instanceId)?.alive) return false;
    this.defaultInstanceId = instanceId;
    return true;
  }

  broadcastState(state: Record<string, unknown>): void {
    for (const conn of this.connections.values()) {
      if (conn.alive) conn.sendStateSync(state);
    }
  }

  probeAllConnectionsNow(): void {
    for (const conn of [...this.connections.values()]) {
      if (conn.alive) void this.runHeartbeat(conn);
    }
  }

  private isUnixSocketAlive(socketPath: string): Promise<boolean> {
    return new Promise((resolveAlive) => {
      const probe = createConnection(socketPath);
      const timer = setTimeout(() => {
        probe.destroy();
        resolveAlive(true);
      }, 300);
      timer.unref?.();
      probe.once("connect", () => {
        clearTimeout(timer);
        probe.destroy();
        resolveAlive(true);
      });
      probe.once("error", (error: NodeJS.ErrnoException) => {
        clearTimeout(timer);
        probe.destroy();
        resolveAlive(error.code !== "ECONNREFUSED" && error.code !== "ENOENT");
      });
    });
  }

  async start(): Promise<void> {
    if (this.server) return;
    await mkdir(dirname(this.connectFilePath), { recursive: true, mode: 0o700 });
    const server = createServer((socket) => this.acceptSocket(socket));

    if (this.mode === "unix") {
      await mkdir(dirname(this.socketPath), { recursive: true, mode: 0o700 });
      const existing = await lstat(this.socketPath).catch(() => null);
      if (existing?.isSocket()) {
        if (await this.isUnixSocketAlive(this.socketPath)) {
          throw new Error(
            `Chrome extension IPC socket "${this.socketPath}" is already in use by another CodexHost instance.`,
          );
        }
        await unlink(this.socketPath).catch(() => undefined);
      }
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(this.socketPath, () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      });
      this.ownsSocketPath = true;
      await chmod(this.socketPath, 0o600).catch(() => undefined);
      const content = `${CONNECT_FILE_HEADER}\nsocket=${this.socketPath}\n`;
      await writeFile(this.connectFilePath, content, { encoding: "utf8", mode: 0o600 });
      this.writtenConnectContent = content;
      this.activeEndpoint = this.socketPath;
    } else {
      const token = randomBytes(32).toString("hex");
      await new Promise<void>((resolveListen, rejectListen) => {
        server.once("error", rejectListen);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", rejectListen);
          resolveListen();
        });
      });
      const address = server.address() as AddressInfo;
      this.tcpToken = token;
      const content = `${CONNECT_FILE_HEADER}\nport=${String(address.port)}\ntoken=${token}\n`;
      await writeFile(this.connectFilePath, content, { encoding: "utf8", mode: 0o600 });
      this.writtenConnectContent = content;
      this.activeEndpoint = `127.0.0.1:${String(address.port)}`;
    }

    server.on("error", () => {
      // Errors on individual sockets are handled per-connection.
    });
    this.server = server;
  }

  async close(): Promise<void> {
    for (const conn of [...this.connections.values()]) {
      this.stopHeartbeat(conn);
      conn.close("CodexHost browser server shutting down");
    }
    this.connections.clear();
    this.heartbeats.clear();
    this.defaultInstanceId = null;

    const srv = this.server;
    this.server = null;
    this.activeEndpoint = null;
    this.tcpToken = null;

    if (srv) {
      await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    }
    if (this.mode === "unix" && this.ownsSocketPath) {
      this.ownsSocketPath = false;
      await unlink(this.socketPath).catch(() => undefined);
    }
    if (this.writtenConnectContent !== null) {
      const current = await readFile(this.connectFilePath, "utf8").catch(() => null);
      if (current === this.writtenConnectContent) {
        await unlink(this.connectFilePath).catch(() => undefined);
      }
      this.writtenConnectContent = null;
    }
  }

  private acceptSocket(socket: Socket): void {
    const decoder = new NativeFrameDecoder();
    const reassembler = new ExtensionChunkReassembler();
    let authenticated = this.mode === "unix";
    let hostBrowserId = "chrome";
    let hostPid: number | null = null;
    let connection: ChromeExtensionConnection | null = null;

    const cleanup = (reason: string) => {
      reassembler.clear();
      if (!connection) return;
      const conn = connection;
      connection = null;
      this.stopHeartbeat(conn);
      if (this.connections.get(conn.instanceId) === conn) {
        this.connections.delete(conn.instanceId);
        if (this.defaultInstanceId === conn.instanceId) {
          this.defaultInstanceId = this.listConnections()[0]?.instanceId ?? null;
        }
      }
      conn.close(reason);
      this.events.onDisconnect?.(conn, reason);
    };

    socket.on("data", (chunk: Buffer) => {
      let frames: unknown[];
      try {
        frames = decoder.push(chunk);
      } catch {
        socket.destroy();
        return;
      }

      for (const frame of frames) {
        let message: unknown;
        try {
          message = reassembler.push(frame);
        } catch {
          socket.destroy();
          return;
        }
        if (message === undefined || typeof message !== "object" || message === null) continue;
        const rec = message as Record<string, unknown>;
        const type = rec.type;

        if (!authenticated) {
          if (
            type === "auth" &&
            typeof rec.token === "string" &&
            this.tcpToken !== null &&
            sameSecret(this.tcpToken, rec.token)
          ) {
            authenticated = true;
            continue;
          }
          socket.destroy();
          return;
        }

        if (type === "hostInfo") {
          if (typeof rec.hostBrowserId === "string" && rec.hostBrowserId.trim()) {
            hostBrowserId = rec.hostBrowserId.trim();
          }
          if (typeof rec.hostPid === "number" && Number.isInteger(rec.hostPid) && rec.hostPid > 0) {
            hostPid = rec.hostPid;
          }
          continue;
        }

        if (type === "hello") {
          const instanceId =
            typeof rec.instanceId === "string" && rec.instanceId.trim()
              ? rec.instanceId.trim()
              : `ext-${randomBytes(6).toString("hex")}`;
          const browserId =
            typeof rec.browserId === "string" && rec.browserId.trim()
              ? rec.browserId.trim()
              : hostBrowserId;
          const sharedTabs = Array.isArray(rec.sharedTabs)
            ? rec.sharedTabs
                .map((item) => normalizeTabInfo(item))
                .filter((item): item is ChromeExtensionTabInfo => item !== undefined)
            : [];

          const previous = this.connections.get(instanceId);
          if (previous) {
            this.stopHeartbeat(previous);
            previous.close("Replaced by reconnecting extension instance");
            this.connections.delete(instanceId);
          }

          connection = new ChromeExtensionConnection(socket, {
            instanceId,
            browserId,
            browserName: browserDisplayName(
              browserId,
              typeof rec.browserName === "string" ? rec.browserName : undefined,
            ),
            browserVersion: typeof rec.browserVersion === "string" ? rec.browserVersion : "",
            userAgent: typeof rec.userAgent === "string" ? rec.userAgent : "",
            profileName:
              typeof rec.profileName === "string" && rec.profileName.trim()
                ? rec.profileName.trim()
                : "Default",
            extensionVersion:
              typeof rec.extensionVersion === "string" ? rec.extensionVersion : "0.1.0",
            extensionId: typeof rec.extensionId === "string" ? rec.extensionId : "",
            hostPid,
            sharedTabs,
          });
          this.connections.set(instanceId, connection);
          if (!this.defaultInstanceId) this.defaultInstanceId = instanceId;
          connection.sendMessage({
            type: "helloAck",
            instanceId,
            serverVersion: "1",
          });
          this.scheduleHeartbeat(connection);
          this.events.onConnect?.(connection);
          continue;
        }

        if (!connection) continue;
        connection.markInbound();

        if (type === "res" && typeof rec.id === "number") {
          connection.handleReply(
            rec.id,
            rec.ok === true,
            rec.result,
            typeof rec.error === "string" ? rec.error : undefined,
          );
        } else if (type === "pong" && typeof rec.ts === "number") {
          connection.handlePong(rec.ts);
        } else if (type === "ping" && typeof rec.ts === "number") {
          connection.sendMessage({ type: "pong", ts: rec.ts });
        } else if (type === "sharedTabs" && Array.isArray(rec.tabs)) {
          const tabs = rec.tabs
            .map((item) => normalizeTabInfo(item))
            .filter((item): item is ChromeExtensionTabInfo => item !== undefined);
          connection.replaceSharedTabs(tabs);
          this.events.onSharedTabsChanged?.(connection);
        } else if (type === "tabUpdated") {
          const tab = normalizeTabInfo(rec.tab);
          if (tab) {
            connection.upsertSharedTab(tab);
            this.events.onTabUpdated?.(connection, tab);
          }
        } else if (type === "tabRemoved" && typeof rec.tabId === "number") {
          connection.removeSharedTab(rec.tabId);
          this.events.onTabRemoved?.(connection, rec.tabId);
        } else if (
          type === "cdpEvent" &&
          typeof rec.tabId === "number" &&
          typeof rec.method === "string"
        ) {
          const params =
            typeof rec.params === "object" && rec.params !== null
              ? (rec.params as Record<string, unknown>)
              : undefined;
          const childSessionId =
            typeof rec.sessionId === "string" && rec.sessionId.trim()
              ? rec.sessionId.trim()
              : undefined;
          this.events.onCdpEvent?.(connection, rec.tabId, rec.method, params, childSessionId);
        } else if (type === "debuggerDetached" && typeof rec.tabId === "number") {
          connection.setTabAttached(rec.tabId, false);
          this.events.onDebuggerDetached?.(
            connection,
            rec.tabId,
            typeof rec.reason === "string" ? rec.reason : "detached",
          );
        } else if (type === "userAction" && typeof rec.action === "string") {
          const payload =
            typeof rec.data === "object" && rec.data !== null
              ? (rec.data as Record<string, unknown>)
              : {};
          this.events.onUserAction?.(connection, rec.action, payload);
        }
      }
    });

    socket.once("close", () => cleanup("socket_closed"));
    socket.once("error", (error) => cleanup(error.message));
  }

  private stopHeartbeat(conn: ChromeExtensionConnection): void {
    const timer = this.heartbeats.get(conn);
    if (timer) clearTimeout(timer);
    this.heartbeats.delete(conn);
  }

  private scheduleHeartbeat(conn: ChromeExtensionConnection): void {
    if (this.heartbeatIntervalMs <= 0 || !conn.alive) return;
    this.stopHeartbeat(conn);
    const timer = setTimeout(() => {
      this.heartbeats.delete(conn);
      void this.runHeartbeat(conn);
    }, this.heartbeatIntervalMs);
    timer.unref?.();
    this.heartbeats.set(conn, timer);
  }

  private async runHeartbeat(conn: ChromeExtensionConnection): Promise<void> {
    if (!conn.alive || this.connections.get(conn.instanceId) !== conn) return;
    try {
      await conn.ping(this.heartbeatTimeoutMs);
      if (conn.alive) this.scheduleHeartbeat(conn);
    } catch {
      conn.missedHeartbeats += 1;
      if (conn.missedHeartbeats >= DEFAULT_MAX_MISSED_HEARTBEATS) {
        this.stopHeartbeat(conn);
        if (this.connections.get(conn.instanceId) === conn) {
          this.connections.delete(conn.instanceId);
          if (this.defaultInstanceId === conn.instanceId) {
            this.defaultInstanceId = this.listConnections()[0]?.instanceId ?? null;
          }
        }
        conn.close("heartbeat_timeout");
        this.events.onDisconnect?.(conn, "heartbeat_timeout");
      } else if (conn.alive) {
        this.scheduleHeartbeat(conn);
      }
    }
  }
}
