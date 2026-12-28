/**
 * Local CDP-over-WebSocket Relay bridging a Chrome Extension connection (`chrome.debugger`)
 * to `playwright-core`'s `chromium.connectOverCDP()`.
 *
 * Exposes ONLY explicitly shared tabs of the connected browser profile as CDP page targets,
 * allowing CodexHost's full Playwright engine (`ariaSnapshotJSON`, `getByRef`, `steps`,
 * `diagnostics`, `dialog`, `run-code`) to drive real Chrome tabs with zero engine rewrite.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

import type {
  ChromeExtensionConnection,
  ChromeExtensionTabInfo,
} from "./chrome-extension-server.ts";

interface CdpMessage {
  readonly id?: number;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
  readonly sessionId?: string;
}

interface RelayedPageTarget {
  readonly tabId: number;
  readonly targetId: string;
  readonly primarySessionId: string;
  readonly sessions: Set<string>;
  url: string;
  title: string;
  attachedToClient: boolean;
}

const DEFAULT_BROWSER_CONTEXT_ID = "codexhost-chrome-default";

export class ChromeExtensionCdpRelay {
  private readonly relayToken = randomBytes(16).toString("hex");
  private readonly wsPath = `/devtools/browser/${this.relayToken}`;
  private readonly httpServer: Server;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 });

  private client: WebSocket | null = null;
  private autoAttachEnabled = false;
  private discoverTargetsEnabled = false;
  private closed = false;

  private readonly targetsByTabId = new Map<number, RelayedPageTarget>();
  private readonly targetsByTargetId = new Map<string, RelayedPageTarget>();
  private readonly targetsBySessionId = new Map<string, RelayedPageTarget>();
  /** Maps child CDP sessionIds (OOPIFs / workers) to their parent tabId. */
  private readonly childSessionToTabId = new Map<string, number>();
  /** Virtual browser-level sessionIds created by `Target.attachToBrowserTarget`. */
  private readonly browserSessions = new Set<string>();

  private port = 0;

  constructor(private readonly conn: ChromeExtensionConnection) {
    this.httpServer = createServer((req, res) => this.handleHttp(req, res));
    this.httpServer.on("upgrade", (req, socket, head) => {
      const pathname = (req.url ?? "").split("?")[0];
      if (this.closed || pathname !== this.wsPath) {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => this.handleClient(ws));
    });
  }

  get wsEndpoint(): string {
    return `ws://127.0.0.1:${String(this.port)}${this.wsPath}`;
  }

  get httpEndpoint(): string {
    return `http://127.0.0.1:${String(this.port)}`;
  }

  getTargetIdForTab(tabId: number): string | undefined {
    return this.targetsByTabId.get(tabId)?.targetId;
  }

  getSessionIdForTab(tabId: number): string | undefined {
    return this.targetsByTabId.get(tabId)?.primarySessionId;
  }

  async start(): Promise<string> {
    if (this.port > 0) return this.wsEndpoint;
    await new Promise<void>((resolveListen, rejectListen) => {
      this.httpServer.once("error", rejectListen);
      this.httpServer.listen(0, "127.0.0.1", () => {
        this.httpServer.off("error", rejectListen);
        resolveListen();
      });
    });
    const addr = this.httpServer.address() as AddressInfo;
    this.port = addr.port;
    for (const tab of this.conn.listSharedTabs()) {
      this.registerOrUpdateTarget(tab);
    }
    return this.wsEndpoint;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const ws of this.wss.clients) ws.terminate();
    this.wss.close();
    await new Promise<void>((resolveClose) => this.httpServer.close(() => resolveClose()));
    this.targetsByTabId.clear();
    this.targetsByTargetId.clear();
    this.targetsBySessionId.clear();
    this.childSessionToTabId.clear();
    this.browserSessions.clear();
  }

  /** Synchronize the shared tab set from the extension and emit CDP target lifecycle events. */
  async syncSharedTabs(tabs: readonly ChromeExtensionTabInfo[]): Promise<void> {
    if (this.closed) return;
    const nextIds = new Set<number>();
    for (const tab of tabs) {
      nextIds.add(tab.tabId);
      const existing = this.targetsByTabId.get(tab.tabId);
      const target = this.registerOrUpdateTarget(tab);
      if (!existing) {
        if (this.discoverTargetsEnabled) {
          this.sendEvent("Target.targetCreated", { targetInfo: this.buildTargetInfo(target) });
        }
        if (this.autoAttachEnabled) {
          await this.attachTargetToClient(target);
        }
      } else if (this.discoverTargetsEnabled) {
        this.sendEvent("Target.targetInfoChanged", { targetInfo: this.buildTargetInfo(target) });
      }
    }

    for (const [tabId, target] of [...this.targetsByTabId]) {
      if (!nextIds.has(tabId)) {
        this.removeTarget(target);
      }
    }
  }

  updateTabMeta(tab: ChromeExtensionTabInfo): void {
    const existing = this.targetsByTabId.get(tab.tabId);
    if (!existing) {
      void this.syncSharedTabs(this.conn.listSharedTabs());
      return;
    }
    existing.url = tab.url;
    existing.title = tab.title;
    if (this.discoverTargetsEnabled) {
      this.sendEvent("Target.targetInfoChanged", { targetInfo: this.buildTargetInfo(existing) });
    }
  }

  handleTabRemoved(tabId: number): void {
    const target = this.targetsByTabId.get(tabId);
    if (target) this.removeTarget(target);
  }

  /**
   * Release a shared tab's CDP target and call `cdp.detach` on the extension when idle,
   * dismissing Chrome's top debugging banner without unsharing or closing the tab.
   */
  async detachTabForIdle(tabId: number): Promise<void> {
    const target = this.targetsByTabId.get(tabId);
    if (target) {
      this.removeTarget(target);
    }
    this.conn.setTabAttached(tabId, false);
    if (this.conn.alive) {
      await this.conn.request("cdp.detach", { tabId }).catch(() => undefined);
    }
  }

  handleDebuggerDetached(tabId: number): void {
    const target = this.targetsByTabId.get(tabId);
    if (!target) return;
    if (target.attachedToClient) {
      target.attachedToClient = false;
      this.sendEvent("Target.detachedFromTarget", {
        sessionId: target.primarySessionId,
        targetId: target.targetId,
      });
    }
    for (const sid of [...target.sessions]) {
      if (sid !== target.primarySessionId) {
        target.sessions.delete(sid);
        this.targetsBySessionId.delete(sid);
      }
    }
    for (const [childSessionId, ownerTabId] of [...this.childSessionToTabId]) {
      if (ownerTabId === tabId) this.childSessionToTabId.delete(childSessionId);
    }
  }

  /** Forward an inbound CDP event emitted by `chrome.debugger.onEvent` to Playwright. */
  handleCdpEvent(
    tabId: number,
    method: string,
    params: Record<string, unknown> | undefined,
    childSessionId?: string,
  ): void {
    const target = this.targetsByTabId.get(tabId);
    if (!target || !this.client || this.client.readyState !== 1) return;

    if (method === "Target.attachedToTarget" && params) {
      const nestedSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
      if (nestedSessionId) {
        this.childSessionToTabId.set(nestedSessionId, tabId);
      }
    } else if (method === "Target.detachedFromTarget" && params) {
      const nestedSessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
      if (nestedSessionId) {
        this.childSessionToTabId.delete(nestedSessionId);
      }
    } else if (method === "Page.frameNavigated" && params) {
      const frame = params.frame as { parentId?: string; url?: string } | undefined;
      if (frame && !frame.parentId && typeof frame.url === "string") {
        target.url = frame.url;
      }
    }

    if (childSessionId) {
      this.sendRaw({ method, params: params ?? {}, sessionId: childSessionId });
      return;
    }
    for (const sid of target.sessions) {
      this.sendRaw({ method, params: params ?? {}, sessionId: sid });
    }
  }

  private registerOrUpdateTarget(tab: ChromeExtensionTabInfo): RelayedPageTarget {
    const existing = this.targetsByTabId.get(tab.tabId);
    if (existing) {
      existing.url = tab.url;
      existing.title = tab.title;
      return existing;
    }
    const targetId =
      tab.cdpTargetId || `ext-target-${String(tab.tabId)}-${randomUUID().slice(0, 8)}`;
    const primarySessionId = `ext-session-${String(tab.tabId)}-${randomUUID().slice(0, 8)}`;
    const target: RelayedPageTarget = {
      tabId: tab.tabId,
      targetId,
      primarySessionId,
      sessions: new Set([primarySessionId]),
      url: tab.url || "about:blank",
      title: tab.title || "",
      attachedToClient: false,
    };
    this.targetsByTabId.set(tab.tabId, target);
    this.targetsByTargetId.set(targetId, target);
    this.targetsBySessionId.set(primarySessionId, target);
    return target;
  }

  private removeTarget(target: RelayedPageTarget): void {
    this.targetsByTabId.delete(target.tabId);
    this.targetsByTargetId.delete(target.targetId);
    for (const sid of target.sessions) {
      this.targetsBySessionId.delete(sid);
    }
    target.sessions.clear();
    for (const [childSessionId, ownerTabId] of [...this.childSessionToTabId]) {
      if (ownerTabId === target.tabId) this.childSessionToTabId.delete(childSessionId);
    }
    if (target.attachedToClient) {
      target.attachedToClient = false;
      this.sendEvent("Target.detachedFromTarget", {
        sessionId: target.primarySessionId,
        targetId: target.targetId,
      });
    }
    this.sendEvent("Target.targetDestroyed", { targetId: target.targetId });
  }

  private buildTargetInfo(target: RelayedPageTarget): Record<string, unknown> {
    return {
      targetId: target.targetId,
      type: "page",
      title: target.title,
      url: target.url || "about:blank",
      attached: target.attachedToClient,
      canAccessOpener: false,
      browserContextId: DEFAULT_BROWSER_CONTEXT_ID,
    };
  }

  private handleHttp(request: IncomingMessage, response: ServerResponse): void {
    const pathname = (request.url ?? "/").split("?")[0];
    if (pathname === "/json/version") {
      const payload = {
        Browser: this.conn.browserVersion
          ? `Chrome/${this.conn.browserVersion}`
          : "Chrome/136.0.0.0",
        "Protocol-Version": "1.3",
        "User-Agent": this.conn.userAgent || "Mozilla/5.0 Chrome/136.0.0.0",
        "V8-Version": "13.0",
        webSocketDebuggerUrl: this.wsEndpoint,
      };
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(payload));
      return;
    }
    if (pathname === "/json/list" || pathname === "/json") {
      const list = [...this.targetsByTabId.values()].map((target) => ({
        id: target.targetId,
        type: "page",
        title: target.title,
        url: target.url || "about:blank",
        webSocketDebuggerUrl: this.wsEndpoint,
      }));
      response.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(list));
      return;
    }
    response.writeHead(404);
    response.end();
  }

  private handleClient(ws: WebSocket): void {
    if (this.client && this.client !== ws) {
      this.client.close(1000, "Replaced by new CDP client");
    }
    this.client = ws;
    this.autoAttachEnabled = false;
    this.discoverTargetsEnabled = false;
    for (const target of this.targetsByTabId.values()) {
      target.attachedToClient = false;
    }

    ws.on("message", (raw) => {
      let msg: CdpMessage;
      try {
        msg = JSON.parse(raw.toString()) as CdpMessage;
      } catch {
        return;
      }
      if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
      void this.handleCommand(ws, msg.id, msg.method, msg.params ?? {}, msg.sessionId);
    });

    ws.once("close", () => {
      if (this.client === ws) {
        this.client = null;
        this.autoAttachEnabled = false;
        this.discoverTargetsEnabled = false;
      }
    });
  }

  private sendRaw(payload: Record<string, unknown>, socket: WebSocket | null = this.client): void {
    if (!socket || socket.readyState !== 1) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      // Ignore send races during close.
    }
  }

  private sendResult(
    socket: WebSocket,
    id: number,
    result: Record<string, unknown>,
    sessionId?: string,
  ): void {
    this.sendRaw(
      {
        id,
        result,
        ...(sessionId ? { sessionId } : {}),
      },
      socket,
    );
  }

  private sendError(
    socket: WebSocket,
    id: number,
    message: string,
    sessionId?: string,
    code = -32000,
  ): void {
    this.sendRaw(
      {
        id,
        error: { code, message },
        ...(sessionId ? { sessionId } : {}),
      },
      socket,
    );
  }

  private sendEvent(method: string, params: Record<string, unknown>, sessionId?: string): void {
    this.sendRaw({
      method,
      params,
      ...(sessionId ? { sessionId } : {}),
    });
  }

  private async ensureExtensionAttached(target: RelayedPageTarget): Promise<void> {
    const res = await this.conn.request<{ targetId?: string }>("cdp.attach", {
      tabId: target.tabId,
    });
    this.conn.setTabAttached(target.tabId, true, res?.targetId);
  }

  private async attachTargetToClient(target: RelayedPageTarget): Promise<void> {
    if (target.attachedToClient || !this.client || this.client.readyState !== 1) return;
    try {
      await this.ensureExtensionAttached(target);
    } catch {
      return;
    }
    if (!this.targetsByTabId.has(target.tabId) || target.attachedToClient) return;
    target.attachedToClient = true;
    target.sessions.add(target.primarySessionId);
    this.targetsBySessionId.set(target.primarySessionId, target);
    this.sendEvent("Target.attachedToTarget", {
      sessionId: target.primarySessionId,
      targetInfo: this.buildTargetInfo(target),
      waitingForDebugger: false,
    });
  }

  private async handleCommand(
    socket: WebSocket,
    id: number,
    method: string,
    params: Record<string, unknown>,
    sessionId?: string,
  ): Promise<void> {
    try {
      if (sessionId && this.browserSessions.has(sessionId)) {
        await this.handleBrowserCommand(socket, id, method, params, sessionId);
        return;
      }
      if (sessionId) {
        await this.handleSessionCommand(socket, id, sessionId, method, params);
        return;
      }
      await this.handleBrowserCommand(socket, id, method, params);
    } catch (error) {
      this.sendError(socket, id, error instanceof Error ? error.message : String(error), sessionId);
    }
  }

  private async handleBrowserCommand(
    socket: WebSocket,
    id: number,
    method: string,
    params: Record<string, unknown>,
    browserSessionId?: string,
  ): Promise<void> {
    const reply = (result: Record<string, unknown>) =>
      this.sendResult(socket, id, result, browserSessionId);
    const fail = (message: string) => this.sendError(socket, id, message, browserSessionId);
    switch (method) {
      case "Browser.getVersion":
        reply({
          protocolVersion: "1.3",
          product: this.conn.browserVersion
            ? `Chrome/${this.conn.browserVersion}`
            : "Chrome/136.0.0.0",
          revision: "1",
          userAgent: this.conn.userAgent || "Mozilla/5.0 Chrome/136.0.0.0",
          jsVersion: "13.0",
        });
        return;

      case "Browser.setDownloadBehavior":
      case "Browser.grantPermissions":
      case "Browser.resetPermissions":
        reply({});
        return;

      case "Target.attachToBrowserTarget": {
        const nextSessionId = `ext-browser-${randomUUID().slice(0, 8)}`;
        this.browserSessions.add(nextSessionId);
        reply({ sessionId: nextSessionId });
        return;
      }

      case "Target.getBrowserContexts":
        reply({ browserContextIds: [] });
        return;

      case "Target.getTargetInfo": {
        const requestedTargetId = typeof params.targetId === "string" ? params.targetId : undefined;
        const target = requestedTargetId
          ? this.targetsByTargetId.get(requestedTargetId)
          : undefined;
        if (target) {
          reply({ targetInfo: this.buildTargetInfo(target) });
        } else {
          reply({
            targetInfo: {
              targetId: "browser",
              type: "browser",
              title: this.conn.browserName,
              url: "",
              attached: true,
              canAccessOpener: false,
            },
          });
        }
        return;
      }

      case "Target.getTargets":
        reply({
          targetInfos: [...this.targetsByTabId.values()].map((t) => this.buildTargetInfo(t)),
        });
        return;

      case "Target.setDiscoverTargets":
        this.discoverTargetsEnabled = params.discover === true;
        reply({});
        if (this.discoverTargetsEnabled) {
          for (const target of this.targetsByTabId.values()) {
            this.sendEvent("Target.targetCreated", { targetInfo: this.buildTargetInfo(target) });
          }
        }
        return;

      case "Target.setAutoAttach":
        this.autoAttachEnabled = params.autoAttach === true;
        if (this.autoAttachEnabled) {
          for (const target of [...this.targetsByTabId.values()]) {
            await this.attachTargetToClient(target);
          }
        }
        reply({});
        return;

      case "Target.attachToTarget": {
        const targetId = typeof params.targetId === "string" ? params.targetId : "";
        const target = this.targetsByTargetId.get(targetId);
        if (!target) {
          fail(`No shared Chrome tab found for targetId "${targetId}".`);
          return;
        }
        await this.ensureExtensionAttached(target);
        const auxSessionId = `ext-aux-${String(target.tabId)}-${randomUUID().slice(0, 8)}`;
        target.sessions.add(auxSessionId);
        this.targetsBySessionId.set(auxSessionId, target);
        reply({ sessionId: auxSessionId });
        return;
      }

      case "Target.detachFromTarget": {
        const detachSessionId = typeof params.sessionId === "string" ? params.sessionId : "";
        this.browserSessions.delete(detachSessionId);
        const target = this.targetsBySessionId.get(detachSessionId);
        if (target) {
          target.sessions.delete(detachSessionId);
          this.targetsBySessionId.delete(detachSessionId);
          if (detachSessionId === target.primarySessionId) {
            target.attachedToClient = false;
          }
        }
        reply({});
        return;
      }

      case "Target.createTarget": {
        const url = typeof params.url === "string" && params.url ? params.url : "about:blank";
        const created = await this.conn.request<{
          tab?: ChromeExtensionTabInfo;
          tabId?: number;
          url?: string;
          title?: string;
        }>("tabs.create", { url, active: params.background !== true });
        const tabInfo: ChromeExtensionTabInfo | undefined =
          created.tab ??
          (typeof created.tabId === "number"
            ? {
                tabId: created.tabId,
                url: created.url ?? url,
                title: created.title ?? "",
                attached: true,
                inGroup: true,
                active: params.background !== true,
              }
            : undefined);
        if (!tabInfo) {
          fail("Chrome extension failed to create a shared tab.");
          return;
        }
        this.conn.upsertSharedTab(tabInfo);
        const target = this.registerOrUpdateTarget(tabInfo);
        if (this.discoverTargetsEnabled) {
          this.sendEvent("Target.targetCreated", { targetInfo: this.buildTargetInfo(target) });
        }
        if (this.autoAttachEnabled) {
          await this.attachTargetToClient(target);
        }
        reply({ targetId: target.targetId });
        return;
      }

      case "Target.activateTarget": {
        const targetId = typeof params.targetId === "string" ? params.targetId : "";
        const target = this.targetsByTargetId.get(targetId);
        if (target) {
          await this.conn.request("tabs.activate", { tabId: target.tabId });
        }
        reply({});
        return;
      }

      case "Target.closeTarget": {
        const targetId = typeof params.targetId === "string" ? params.targetId : "";
        const target = this.targetsByTargetId.get(targetId);
        if (target) {
          await this.conn.request("tabs.close", { tabId: target.tabId }).catch(() => undefined);
          this.removeTarget(target);
        }
        reply({ success: true });
        return;
      }

      default:
        reply({});
    }
  }

  private async handleSessionCommand(
    socket: WebSocket,
    id: number,
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const directTarget = this.targetsBySessionId.get(sessionId);
    const childOwnerTabId = directTarget ? undefined : this.childSessionToTabId.get(sessionId);
    const tabId = directTarget?.tabId ?? childOwnerTabId;
    if (tabId === undefined) {
      this.sendError(socket, id, `Unknown CDP session "${sessionId}".`, sessionId);
      return;
    }

    // Intercept page-level Target.getTargetInfo cleanly without bothering chrome.debugger.
    if (method === "Target.getTargetInfo" && directTarget) {
      this.sendResult(socket, id, { targetInfo: this.buildTargetInfo(directTarget) }, sessionId);
      return;
    }

    if (method === "Page.close" && directTarget) {
      await this.conn.request("tabs.close", { tabId: directTarget.tabId }).catch(() => undefined);
      this.removeTarget(directTarget);
      this.sendResult(socket, id, {}, sessionId);
      return;
    }

    try {
      const result = await this.conn.request<Record<string, unknown>>("cdp.send", {
        tabId,
        method,
        params,
        ...(childOwnerTabId !== undefined ? { sessionId } : {}),
      });
      this.sendResult(socket, id, result ?? {}, sessionId);
    } catch (error) {
      // Playwright calls Target.setAutoAttach / Emulation.setFocusEmulationEnabled on every page;
      // some Chromium builds reject these inside chrome.debugger. Degrade gracefully when safe.
      if (
        method === "Target.setAutoAttach" ||
        method === "Emulation.setFocusEmulationEnabled" ||
        method === "Page.setDownloadBehavior" ||
        method === "Browser.setDownloadBehavior"
      ) {
        this.sendResult(socket, id, {}, sessionId);
        return;
      }
      throw error;
    }
  }
}
