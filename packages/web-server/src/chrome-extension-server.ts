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
import {
  formatChromeExtensionTabKey,
  type ChromeExtensionSharedTabSummary,
} from "@codexhost/shared-contracts/chrome-extension-browser";
import {
  encodePackets,
  packetStream,
  PartInbox,
  transferIdleMs,
  type Packet,
} from "./chrome-bridge-codec.ts";
import {
  chromeExtensionConnectFilePath,
  chromeExtensionUnixSocketPath,
} from "./chrome-extension-native-host.ts";

const CONNECT_FILE_HEADER = "codexhost-chrome-host 1";
const protocolVersion = 2;

export interface ChromeExtensionTabInfo {
  readonly tabId: number;
  readonly url: string;
  readonly title: string;
  readonly attached: boolean;
  readonly inGroup: boolean;
  readonly active: boolean;
  readonly cdpTargetId?: string | undefined;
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
    params: Packet | undefined,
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
    payload: Packet,
  ) => void;
}

export interface ChromeExtensionServerOptions {
  readonly dataDirectory: string;
  readonly mode?: "unix" | "tcp" | undefined;
  readonly socketPath?: string | undefined;
  readonly connectFilePath?: string | undefined;
  readonly idleMs?: number | undefined;
  readonly probeTimeoutMs?: number;
  readonly registrationTimeoutMs?: number;
  readonly events?: ChromeExtensionServerEvents;
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

function record(value: unknown): Packet | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Packet)
    : undefined;
}

function normalizeTab(value: unknown): ChromeExtensionTabInfo | undefined {
  const tab = record(value);
  if (!tab || typeof tab.tabId !== "number" || !Number.isSafeInteger(tab.tabId) || tab.tabId <= 0)
    return;
  return {
    tabId: tab.tabId,
    title: text(tab.title),
    url: text(tab.url),
    active: tab.active === true,
    inGroup: tab.inGroup === true,
    attached: tab.attached === true,
    cdpTargetId: text(tab.cdpTargetId) || undefined,
  };
}

const browserNames: Record<string, string> = {
  chrome: "Google Chrome",
  "chrome-beta": "Google Chrome Beta",
  "chrome-canary": "Google Chrome Canary",
  "chrome-dev": "Google Chrome Dev",
  edge: "Microsoft Edge",
  brave: "Brave",
  arc: "Arc",
  dia: "Dia",
  vivaldi: "Vivaldi",
  opera: "Opera",
  chromium: "Chromium",
};

function send(socket: Socket, body: Packet): void {
  for (const bytes of encodePackets({ jsonrpc: "2.0", ...body })) socket.write(bytes);
}

interface Call {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
  expire: () => void;
}

export class ChromeExtensionConnection {
  readonly connectedAt = Date.now();
  readonly browserId: string;
  readonly browserName: string;
  readonly browserVersion: string;
  readonly userAgent: string;
  readonly profileName: string;
  readonly extensionVersion: string;
  readonly extensionId: string;
  readonly hostPid: number | null;
  lastPingLatencyMs: number | null = null;
  lastInboundAt = this.connectedAt;
  private readonly tabs = new Map<number, ChromeExtensionTabInfo>();
  private readonly calls = new Map<number, Call>();
  private sequence = 0;
  private wakeup?: NodeJS.Timeout;
  private activity = 0;

  constructor(
    private readonly socket: Socket,
    readonly connectionEpoch: number,
    readonly instanceId: string,
    registration: Packet,
    host: Packet,
    private readonly options: ChromeExtensionServerOptions,
  ) {
    this.browserId = text(registration.browserId, text(host.hostBrowserId, "chrome"));
    this.browserName = text(registration.browserName, browserNames[this.browserId] ?? "Chrome");
    this.browserVersion = text(registration.browserVersion);
    this.userAgent = text(registration.userAgent);
    this.profileName = text(registration.profileName, "Default");
    this.extensionVersion = text(registration.extensionVersion, "0.1.0");
    this.extensionId = text(registration.extensionId);
    this.hostPid =
      typeof host.hostPid === "number" && Number.isInteger(host.hostPid) && host.hostPid > 0
        ? host.hostPid
        : null;
    if (Array.isArray(registration.sharedTabs)) this.replaceTabs(registration.sharedTabs);
    this.inbound();
  }

  get alive(): boolean {
    return !this.socket.destroyed;
  }
  listSharedTabs(): ChromeExtensionTabInfo[] {
    return [...this.tabs.values()];
  }
  getSharedTab(tabId: number) {
    return this.tabs.get(tabId);
  }
  upsertSharedTab(tab: ChromeExtensionTabInfo): void {
    this.tabs.set(tab.tabId, tab);
  }
  removeSharedTab(tabId: number): boolean {
    return this.tabs.delete(tabId);
  }
  setTabAttached(tabId: number, attached: boolean, cdpTargetId?: string): void {
    const tab = this.tabs.get(tabId);
    if (tab)
      this.upsertSharedTab({ ...tab, attached, cdpTargetId: cdpTargetId ?? tab.cdpTargetId });
  }
  private replaceTabs(values: unknown[]): void {
    this.tabs.clear();
    for (const value of values) {
      const tab = normalizeTab(value);
      if (tab) this.upsertSharedTab(tab);
    }
  }
  listSharedTabSummaries(): ChromeExtensionSharedTabSummary[] {
    return this.listSharedTabs().map(({ tabId, url, title, active, inGroup, attached }) => ({
      tabKey: formatChromeExtensionTabKey(this.instanceId, tabId),
      instanceId: this.instanceId,
      tabId,
      url,
      title,
      active,
      inGroup,
      attached,
    }));
  }

  notify(method: string, params: Packet): void {
    if (this.alive) send(this.socket, { method, params });
  }

  request<T = Packet>(method: string, params: Packet = {}, timeoutMs = transferIdleMs): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (!this.alive) throw new Error("Browser RPC channel closed");
      const id = ++this.sequence;
      send(this.socket, { id, method, params });
      const expire = () => {
        this.calls.delete(id);
        reject(new Error(`No reply to ${method} before the RPC deadline`));
      };
      this.calls.set(id, {
        resolve: resolve as Call["resolve"],
        reject,
        expire,
        timer: setTimeout(expire, timeoutMs).unref(),
      });
    });
  }

  async ping(timeoutMs = this.options.probeTimeoutMs ?? 5_000): Promise<number> {
    const start = Date.now();
    await this.request("session.ping", {}, timeoutMs);
    this.lastPingLatencyMs = Math.max(0, Date.now() - start);
    return this.lastPingLatencyMs;
  }

  private inbound(): void {
    this.lastInboundAt = Date.now();
    const revision = ++this.activity;
    const idle = this.options.idleMs ?? 20_000;
    if (idle <= 0) return;
    if (this.wakeup) clearTimeout(this.wakeup);
    this.wakeup = setTimeout(() => void this.confirmIdle(revision), idle).unref();
  }

  private async confirmIdle(revision: number): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!this.alive || revision !== this.activity) return;
      try {
        await this.ping();
        return;
      } catch {
        // Any intervening traffic invalidates both attempts, even within the same millisecond.
        if (revision !== this.activity) return;
      }
    }
    this.close("Browser stopped responding to idle probes");
  }

  progress(transferId: string): void {
    this.inbound();
    const reply = /^reply:(\d+):/.exec(transferId);
    const call = reply && this.calls.get(Number(reply[1]));
    if (call) {
      clearTimeout(call.timer);
      call.timer = setTimeout(call.expire, transferIdleMs).unref();
    }
  }

  receive(message: Packet): void {
    const { id, method, result, error } = message;
    if (method === undefined) {
      const failure = record(error);
      if (
        typeof id !== "number" ||
        "result" in message === "error" in message ||
        ("error" in message &&
          (typeof failure?.code !== "number" || typeof failure.message !== "string"))
      )
        return;
      this.inbound();
      const call = this.calls.get(id);
      if (!call) return;
      clearTimeout(call.timer);
      this.calls.delete(id);
      if (failure)
        call.reject(Object.assign(new Error(String(failure.message)), { code: failure.code }));
      else call.resolve(result);
      return;
    }
    if (
      typeof method !== "string" ||
      !method ||
      (message.params !== undefined && !record(message.params))
    )
      return;
    this.inbound();
    if (id !== undefined) {
      if (method === "session.ping") send(this.socket, { id, result: {} });
      else
        send(this.socket, {
          id,
          error: { code: -32601, message: `Unknown session method: ${method}` },
        });
      return;
    }
    const events = this.options.events;
    const params = record(message.params) ?? {};
    const { tabId } = params;
    switch (method) {
      case "tabs.replace":
        if (!Array.isArray(params.tabs)) return;
        this.replaceTabs(params.tabs);
        events?.onSharedTabsChanged?.(this);
        break;
      case "tabs.updated": {
        const tab = normalizeTab(params.tab);
        if (!tab) return;
        this.upsertSharedTab(tab);
        events?.onTabUpdated?.(this, tab);
        break;
      }
      case "tabs.removed":
        if (typeof tabId !== "number") return;
        this.removeSharedTab(tabId);
        events?.onTabRemoved?.(this, tabId);
        break;
      case "cdp.event":
        if (typeof tabId === "number" && typeof params.method === "string") {
          events?.onCdpEvent?.(
            this,
            tabId,
            params.method,
            record(params.params),
            text(params.sessionId) || undefined,
          );
        }
        break;
      case "debugger.detached":
        if (typeof tabId !== "number") return;
        this.setTabAttached(tabId, false);
        events?.onDebuggerDetached?.(this, tabId, text(params.reason, "detached"));
        break;
      case "overlay.action":
        if (typeof params.action === "string")
          events?.onUserAction?.(this, params.action, record(params.data) ?? params);
    }
  }

  close(reason = "Browser RPC channel closed"): void {
    clearTimeout(this.wakeup);
    for (const call of this.calls.values()) {
      clearTimeout(call.timer);
      call.reject(new Error(reason));
    }
    this.calls.clear();
    this.socket.destroy();
  }
}

function sameSecret(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export class ChromeExtensionServer {
  private readonly mode: "unix" | "tcp";
  private readonly socketPath: string;
  private readonly connectFilePath: string;
  private server: Server | null = null;
  private activeEndpoint: string | null = null;
  private ownsSocketPath = false;
  private writtenConnectContent: string | null = null;
  private tcpToken: string | null = null;
  private defaultInstanceId: string | null = null;
  private epoch = 0;
  private readonly sockets = new Set<Socket>();
  private readonly connections = new Map<string, ChromeExtensionConnection>();

  constructor(private readonly options: ChromeExtensionServerOptions) {
    this.mode = options.mode ?? (process.platform === "win32" ? "tcp" : "unix");
    this.socketPath = options.socketPath ?? chromeExtensionUnixSocketPath(options.dataDirectory);
    this.connectFilePath =
      options.connectFilePath ?? chromeExtensionConnectFilePath(options.dataDirectory);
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
    if (this.defaultInstanceId && this.getConnection(this.defaultInstanceId))
      return this.defaultInstanceId;
    return this.listConnections()[0]?.instanceId ?? null;
  }
  getDefaultConnection(): ChromeExtensionConnection | undefined {
    const id = this.getDefaultInstanceId();
    return id ? this.getConnection(id) : undefined;
  }
  setDefaultInstanceId(instanceId: string): boolean {
    if (!this.getConnection(instanceId)) return false;
    this.defaultInstanceId = instanceId;
    return true;
  }
  broadcastState(state: Packet): void {
    for (const conn of this.connections.values()) conn.notify("bridge.syncState", state);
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
    for (const conn of this.connections.values()) conn.close();
    for (const socket of this.sockets) socket.destroy();
    this.connections.clear();
    this.defaultInstanceId = null;
    const srv = this.server;
    this.server = null;
    this.activeEndpoint = null;
    this.tcpToken = null;
    if (srv) await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
    if (this.mode === "unix" && this.ownsSocketPath) {
      this.ownsSocketPath = false;
      await unlink(this.socketPath).catch(() => undefined);
    }
    if (this.writtenConnectContent !== null) {
      const current = await readFile(this.connectFilePath, "utf8").catch(() => null);
      if (current === this.writtenConnectContent)
        await unlink(this.connectFilePath).catch(() => undefined);
      this.writtenConnectContent = null;
    }
  }

  private acceptSocket(socket: Socket): void {
    const epoch = ++this.epoch;
    this.sockets.add(socket);
    const deadline = setTimeout(
      () => socket.destroy(),
      this.options.registrationTimeoutMs ?? 12_000,
    ).unref();
    const inbox = new PartInbox();
    const reader = packetStream();
    let authenticated = this.mode === "unix";
    let host: Packet = {};
    let session: ChromeExtensionConnection | undefined;
    let reason = "Browser transport ended";
    const abort = (error: Error) => {
      reason = error.message;
      socket.destroy();
    };
    socket.once("error", abort);
    reader.once("error", abort);
    socket.once("close", () => {
      this.sockets.delete(socket);
      clearTimeout(deadline);
      reader.destroy();
      inbox.dispose();
      if (!session) return;
      session.close(reason);
      if (this.connections.get(session.instanceId)?.connectionEpoch !== epoch) return;
      this.connections.delete(session.instanceId);
      if (this.defaultInstanceId === session.instanceId)
        this.defaultInstanceId = this.getDefaultInstanceId();
      this.options.events?.onDisconnect?.(session, reason);
    });
    socket.pipe(reader).on("data", (packet: Packet) => {
      if (socket.destroyed || socket.writableEnded) return;
      if (!authenticated) {
        const token = record(packet.params)?.token;
        authenticated =
          packet.jsonrpc === "2.0" &&
          packet.method === "host.authenticate" &&
          !("id" in packet) &&
          typeof token === "string" &&
          this.tcpToken !== null &&
          sameSecret(this.tcpToken, token);
        if (!authenticated) socket.destroy();
        return;
      }
      const message = inbox.accept(packet);
      if (!message) {
        session?.progress((packet.params as { transferId: string }).transferId);
        return;
      }
      if (message.jsonrpc !== "2.0") return socket.destroy();
      if (session) return session.receive(message);
      const { method, id } = message;
      const params = record(message.params) ?? {};
      if (method === "host.identify" && id === undefined) {
        host = params;
        return;
      }
      if (typeof id !== "number" && typeof id !== "string") return socket.destroy();
      const refuse = (code: number, detail: string) => {
        send(socket, { id, error: { code, message: detail } });
        socket.end(() => socket.destroy());
      };
      if (method !== "session.register")
        return refuse(-32601, "Register the browser session first");
      if (params.protocolVersion !== protocolVersion)
        return refuse(-32002, "Unsupported bridge protocolVersion; expected 2");
      const instanceId = text(params.instanceId);
      if (!instanceId) return refuse(-32602, "session.register requires instanceId");
      const previous = this.connections.get(instanceId);
      if (previous && previous.connectionEpoch > epoch)
        return refuse(-32003, "A newer browser session is active");
      clearTimeout(deadline);
      session = new ChromeExtensionConnection(
        socket,
        epoch,
        instanceId,
        params,
        host,
        this.options,
      );
      this.connections.set(instanceId, session);
      this.defaultInstanceId ??= instanceId;
      previous?.close("Browser session replaced");
      send(socket, { id, result: { instanceId, protocolVersion, connectionEpoch: epoch } });
      this.options.events?.onConnect?.(session);
    });
  }
}
