/**
 * Composes `ChromeExtensionServer`, per-instance `ChromeExtensionCdpRelay`, `playwright-core`
 * `connectOverCDP()`, and `SidebarBrowser` external tab mounting.
 *
 * Any shared tab in the user's real Chrome browser is surfaced as a standard Playwright-backed
 * `SidebarBrowserTab` (`chrome:<instanceId>:<tabId>`), letting the existing `SidebarBrowserCollabController`
 * and `codexhost browser` CLI reuse 100% of snapshot/steps/diagnostics/dialog/sandbox/handoff logic.
 */

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import {
  CHROME_EXTENSION_CHANGED_EVENT,
  CHROME_EXTENSION_ID,
  CHROME_EXTENSION_NATIVE_HOST_NAME,
  CHROME_EXTENSION_PING_METHOD,
  CHROME_EXTENSION_REGISTER_METHOD,
  CHROME_EXTENSION_REVEAL_METHOD,
  CHROME_EXTENSION_SET_DEFAULT_METHOD,
  CHROME_EXTENSION_SET_IDLE_DETACH_METHOD,
  CHROME_EXTENSION_SETUP_METHOD,
  CHROME_EXTENSION_STATUS_METHOD,
  CHROME_EXTENSION_USE_IN_SESSION_METHOD,
  DEFAULT_CHROME_EXTENSION_IDLE_DETACH_MODE,
  formatChromeExtensionTabKey,
  isChromeExtensionIdleDetachMode,
  parseChromeExtensionTabKey,
  resolveChromeExtensionIdleDetachMs,
  type ChromeExtensionIdleDetachMode,
  type ChromeExtensionInstanceSummary,
  type ChromeExtensionRegistrationResult,
  type ChromeExtensionSetupResult,
  type ChromeExtensionStatusSnapshot,
  type ChromeExtensionUseInSessionResult,
} from "@codexhost/shared-contracts/chrome-extension-browser";
import type {
  SidebarBrowserControlMode,
  SidebarBrowserControlState,
} from "@codexhost/shared-contracts/sidebar-browser";

import { ChromeExtensionCdpRelay } from "./chrome-extension-cdp-relay.ts";
import {
  chromeExtensionHostDir,
  launchChromeExtensionSetup,
  registerChromeNativeMessagingHost,
  resolveChromeExtensionDirectory,
  revealChromeExtensionDirectory,
} from "./chrome-extension-native-host.ts";
import { ChromeTabOverlayController } from "./chrome-extension-overlay.ts";
import {
  ChromeExtensionServer,
  type ChromeExtensionConnection,
  type ChromeExtensionTabInfo,
} from "./chrome-extension-server.ts";
import type { SidebarBrowserTab, SidebarBrowserTabOptions } from "./sidebar-browser-tab.ts";
import type { SidebarBrowser } from "./sidebar-browser.ts";
import type { EventHub, RpcRegistry } from "./transport.ts";

interface ConnectedExtensionRuntime {
  readonly conn: ChromeExtensionConnection;
  readonly relay: ChromeExtensionCdpRelay;
  browser?: Browser | undefined;
  context?: BrowserContext | undefined;
  connecting?: Promise<BrowserContext> | undefined;
  readonly pagesByTabId: Map<number, Page>;
  readonly tabIdByPage: WeakMap<Page, number>;
  readonly overlaysByTabKey: Map<string, ChromeTabOverlayController>;
  readonly mountingByTabKey: Map<string, Promise<SidebarBrowserTab | undefined>>;
  readonly idleDetachTimers: Map<number, ReturnType<typeof setTimeout>>;
  readonly lastControlModeByTab: Map<number, SidebarBrowserControlMode>;
}

export interface ChromeExtensionBridgeOptions {
  readonly dataDirectory: string;
  readonly browser: SidebarBrowser;
  readonly rpc?: Pick<RpcRegistry, "register"> | undefined;
  readonly events?: Pick<EventHub, "emit"> | undefined;
  readonly autoRegisterNativeHost?: boolean | undefined;
  readonly serverMode?: "unix" | "tcp" | undefined;
  readonly socketPath?: string | undefined;
  readonly connectFilePath?: string | undefined;
  readonly idleMs?: number | undefined;
  readonly initialIdleDetachMode?: ChromeExtensionIdleDetachMode | undefined;
  readonly launcherExecutable?: string | undefined;
  readonly onQueueSessionMessage?:
    | ((payload: { readonly sessionId: string; readonly text: string }) => Promise<boolean>)
    | undefined;
}

export class ChromeExtensionBridge {
  readonly server: ChromeExtensionServer;
  private readonly runtimes = new Map<string, ConnectedExtensionRuntime>();
  private readonly listeners = new Set<(snapshot: ChromeExtensionStatusSnapshot) => void>();
  private lastRegistration: ChromeExtensionRegistrationResult | null = null;
  private extensionDirectory: string | null = null;
  private webAppUrl: string | null = null;
  private appIconRevision = 0;
  private idleDetachMode: ChromeExtensionIdleDetachMode;
  private liveStatusWriteChain: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly options: ChromeExtensionBridgeOptions) {
    this.idleDetachMode =
      options.initialIdleDetachMode ?? DEFAULT_CHROME_EXTENSION_IDLE_DETACH_MODE;
    this.server = new ChromeExtensionServer({
      dataDirectory: options.dataDirectory,
      mode: options.serverMode,
      socketPath: options.socketPath,
      connectFilePath: options.connectFilePath,
      idleMs: options.idleMs,
      events: {
        onConnect: (conn) => void this.handleConnect(conn),
        onDisconnect: (conn) => void this.handleDisconnect(conn),
        onSharedTabsChanged: (conn) => void this.handleSharedTabsChanged(conn),
        onTabUpdated: (conn, tab) => this.handleTabUpdated(conn, tab),
        onTabRemoved: (conn, tabId) => void this.handleTabRemoved(conn, tabId),
        onCdpEvent: (conn, tabId, method, params, childSessionId) => {
          this.runtimes
            .get(conn.instanceId)
            ?.relay.handleCdpEvent(tabId, method, params, childSessionId);
        },
        onDebuggerDetached: (conn, tabId) => {
          const runtime = this.runtimes.get(conn.instanceId);
          if (runtime) {
            runtime.relay.handleDebuggerDetached(tabId);
            runtime.pagesByTabId.delete(tabId);
            const tabKey = formatChromeExtensionTabKey(conn.instanceId, tabId);
            runtime.overlaysByTabKey.get(tabKey)?.dispose();
            runtime.overlaysByTabKey.delete(tabKey);
            void this.options.browser.closeTab(tabKey).catch(() => undefined);
          }
          this.emitStatusChanged();
        },
        onUserAction: (conn, action, data) => this.handleUserAction(conn, action, data),
      },
    });
  }

  async start(): Promise<void> {
    this.extensionDirectory = await resolveChromeExtensionDirectory({
      launcherExecutable: this.options.launcherExecutable,
    });
    await this.loadPreferences();
    await this.server.start();
    if (this.options.autoRegisterNativeHost !== false) {
      this.lastRegistration = await registerChromeNativeMessagingHost({
        dataDirectory: this.options.dataDirectory,
        launcherExecutable: this.options.launcherExecutable,
      }).catch((error: unknown) => ({
        ok: false,
        nativeHostPath: null,
        extensionId: CHROME_EXTENSION_ID,
        hostName: CHROME_EXTENSION_NATIVE_HOST_NAME,
        registeredBrowsers: [],
        targets: [],
        errorCode: "registration_failed" as const,
        error: error instanceof Error ? error.message : String(error),
      }));
    }
    this.registerRpc();
    this.emitStatusChanged();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const runtimes = [...this.runtimes.values()];
    this.runtimes.clear();
    await Promise.all(runtimes.map((rt) => this.teardownRuntime(rt)));
    await this.server.close();
    await this.liveStatusWriteChain;
    await rm(this.liveStatusPath(), { force: true }).catch(() => undefined);
  }

  setWebAppUrl(url: string): void {
    this.webAppUrl = url;
    this.server.broadcastState({ webAppUrl: url });
  }

  private async refreshAppIcon(): Promise<void> {
    if (this.closed || !this.hasConnectedExtension()) return;
    const revision = ++this.appIconRevision;
    let appIcon = "obsidian";
    try {
      const file = join(this.options.dataDirectory, "desktop-shell-app-icon-v1.json");
      const saved = JSON.parse(await readFile(file, "utf8"));
      const icon = typeof saved?.icon === "string" ? saved.icon.trim().toLowerCase() : "";
      if (["otter-white", "otter-wave", "otter-midnight"].includes(icon)) appIcon = icon;
    } catch {
      // Missing or corrupt preferences use the packaged default.
    }
    if (this.closed || revision !== this.appIconRevision) return;
    // Do not resend the side panel login URL on icon changes. Older workers ignore this notification.
    for (const conn of this.server.listConnections()) {
      conn.notify("bridge.syncAppIcon", { appIcon });
    }
  }

  onStatusChanged(listener: (snapshot: ChromeExtensionStatusSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  hasConnectedExtension(): boolean {
    return this.server.listConnections().length > 0;
  }

  status(): ChromeExtensionStatusSnapshot {
    const defaultId = this.server.getDefaultInstanceId();
    const instances: ChromeExtensionInstanceSummary[] = this.server
      .listConnections()
      .map((conn) => {
        const sharedTabs = conn.listSharedTabSummaries();
        return {
          instanceId: conn.instanceId,
          browserId: conn.browserId,
          browserName: conn.browserName,
          browserVersion: conn.browserVersion,
          profileName: conn.profileName,
          extensionVersion: conn.extensionVersion,
          extensionId: conn.extensionId,
          hostPid: conn.hostPid,
          connectedAt: conn.connectedAt,
          lastPingLatencyMs: conn.lastPingLatencyMs,
          activeTabs: sharedTabs.filter((tab) => tab.attached).length,
          sharedTabs,
          isDefault: conn.instanceId === defaultId,
        };
      });
    return {
      ipcListening: this.server.listening,
      ipcEndpoint: this.server.ipcEndpoint,
      extensionId: CHROME_EXTENSION_ID,
      hostName: CHROME_EXTENSION_NATIVE_HOST_NAME,
      extensionDirectory: this.extensionDirectory,
      defaultInstanceId: defaultId,
      idleDetachMode: this.idleDetachMode,
      instances,
      sharedTabs: instances.flatMap((instance) => instance.sharedTabs),
      registration: this.lastRegistration,
    };
  }

  async registerNativeHost(): Promise<ChromeExtensionRegistrationResult> {
    this.lastRegistration = await registerChromeNativeMessagingHost({
      dataDirectory: this.options.dataDirectory,
      launcherExecutable: this.options.launcherExecutable,
    });
    this.emitStatusChanged();
    return this.lastRegistration;
  }

  async runGuidedSetup(): Promise<ChromeExtensionSetupResult> {
    this.extensionDirectory ??= await resolveChromeExtensionDirectory({
      launcherExecutable: this.options.launcherExecutable,
    });
    const result = await launchChromeExtensionSetup({
      dataDirectory: this.options.dataDirectory,
      extensionDirectory: this.extensionDirectory,
      launcherExecutable: this.options.launcherExecutable,
    });
    this.lastRegistration = result.registration;
    this.extensionDirectory = result.extensionDirectory;
    this.emitStatusChanged();
    return result;
  }

  async setIdleDetachMode(
    mode: ChromeExtensionIdleDetachMode,
  ): Promise<ChromeExtensionStatusSnapshot> {
    this.idleDetachMode = mode;
    await this.savePreferences();
    for (const runtime of this.runtimes.values()) {
      for (const tab of runtime.conn.listSharedTabs()) {
        const tabKey = formatChromeExtensionTabKey(runtime.conn.instanceId, tab.tabId);
        const mounted = this.options.browser.getTab(tabKey);
        if (mounted && mounted.controlMode === "idle") {
          this.scheduleIdleDetach(runtime, tab.tabId);
        } else if (mode === "manual") {
          this.clearIdleDetachTimer(runtime, tab.tabId);
        }
      }
    }
    this.emitStatusChanged();
    return this.status();
  }

  /** Queue a polite handoff message into the active session asking the Agent to switch to local Chrome. */
  async useInSession(input: {
    readonly sessionId: string;
    readonly url?: string | undefined;
  }): Promise<ChromeExtensionUseInSessionResult> {
    const sessionId = input.sessionId.trim();
    if (!sessionId) {
      return { ok: false, delivered: false, error: "No active session to notify." };
    }
    if (!this.hasConnectedExtension()) {
      return {
        ok: false,
        delivered: false,
        error: "Chrome extension is not connected.",
      };
    }
    if (!this.options.onQueueSessionMessage) {
      return {
        ok: false,
        delivered: false,
        error: "Session message queue is unavailable.",
      };
    }
    const cleanUrl =
      typeof input.url === "string" && /^https?:\/\//iu.test(input.url.trim())
        ? input.url.trim()
        : undefined;
    const text = cleanUrl
      ? `请改为使用我已连接的本机原生 Chrome 浏览器继续处理当前任务（目标页面：${cleanUrl}）。优先通过 \`codexhost browser tabs\` 复用我已共享的 \`chrome:...\` 标签页，或直接运行 \`codexhost browser open ${cleanUrl} --target chrome\`。`
      : "请改为使用我已连接的本机原生 Chrome 浏览器进行操作：先通过 `codexhost browser tabs` 查看我已共享的 `chrome:...` 标签页，或使用 `codexhost browser open <url> --target chrome` 在我本机 Chrome 中打开。";
    try {
      const delivered = await this.options.onQueueSessionMessage({ sessionId, text });
      return delivered
        ? { ok: true, delivered: true }
        : { ok: false, delivered: false, error: "Failed to queue message into session." };
    } catch (error) {
      return {
        ok: false,
        delivered: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Explicitly close a real Chrome tab requested via `browser close` (distinct from idle detach). */
  async closeExternalTab(tabKey: string): Promise<boolean> {
    const parsed = parseChromeExtensionTabKey(tabKey);
    if (!parsed) {
      return await this.options.browser.closeTab(tabKey);
    }
    const runtime = this.runtimes.get(parsed.instanceId);
    if (runtime) {
      this.clearIdleDetachTimer(runtime, parsed.tabId);
      runtime.lastControlModeByTab.delete(parsed.tabId);
      runtime.overlaysByTabKey.get(tabKey)?.dispose();
      runtime.overlaysByTabKey.delete(tabKey);
      runtime.pagesByTabId.delete(parsed.tabId);
      runtime.relay.handleTabRemoved(parsed.tabId);
      runtime.conn.removeSharedTab(parsed.tabId);
    }
    const closedLocal = await this.options.browser.closeTab(tabKey).catch(() => false);
    if (runtime && runtime.conn.alive) {
      await runtime.conn.request("tabs.close", { tabId: parsed.tabId }).catch(() => undefined);
    }
    this.emitStatusChanged();
    return closedLocal;
  }

  /** Re-attach a previously idle-detached Chrome tab seamlessly on the next Agent command. */
  async reattachExternalTab(tabKey: string): Promise<SidebarBrowserTab | undefined> {
    const parsed = parseChromeExtensionTabKey(tabKey);
    if (!parsed) return undefined;
    const runtime = this.runtimes.get(parsed.instanceId);
    if (!runtime || !runtime.conn.alive) return undefined;
    if (!runtime.conn.getSharedTab(parsed.tabId)) return undefined;
    this.clearIdleDetachTimer(runtime, parsed.tabId);
    return await this.openExternalTab({ tabKey });
  }

  async revealExtensionFolder(): Promise<{ ok: boolean; path: string | null }> {
    this.extensionDirectory ??= await resolveChromeExtensionDirectory({
      launcherExecutable: this.options.launcherExecutable,
    });
    if (!this.extensionDirectory) return { ok: false, path: null };
    const ok = await revealChromeExtensionDirectory(this.extensionDirectory);
    return { ok, path: this.extensionDirectory };
  }

  setDefaultInstance(instanceId: string): ChromeExtensionStatusSnapshot {
    this.server.setDefaultInstanceId(instanceId);
    this.emitStatusChanged();
    return this.status();
  }

  async pingInstance(
    instanceId?: string,
  ): Promise<{ ok: boolean; latencyMs?: number; error?: string }> {
    const conn = instanceId
      ? this.server.getConnection(instanceId)
      : this.server.getDefaultConnection();
    if (!conn) {
      return { ok: false, error: "Chrome extension is not connected." };
    }
    try {
      const latencyMs = await conn.ping();
      this.emitStatusChanged();
      return { ok: true, latencyMs };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Open or attach a tab in the user's real Chrome browser via the connected extension,
   * mounting its Playwright `Page` into `SidebarBrowser` so all existing collab commands work.
   */
  async openExternalTab(options: {
    readonly tabKey?: string | undefined;
    readonly url?: string | undefined;
    readonly newTab?: boolean | undefined;
    readonly tabInit?: Pick<
      SidebarBrowserTabOptions,
      "collabTab" | "createdByAgent" | "boundThreadId" | "boundAgentLabel" | "originHostId"
    >;
  }): Promise<SidebarBrowserTab | undefined> {
    const parsedKey = options.tabKey ? parseChromeExtensionTabKey(options.tabKey) : undefined;
    const runtime = parsedKey ? this.runtimes.get(parsedKey.instanceId) : this.getDefaultRuntime();
    if (!runtime || !runtime.conn.alive) return undefined;

    const context = await this.ensurePlaywrightContext(runtime);

    // 1. Reuse explicitly requested shared Chrome tab.
    if (parsedKey) {
      this.clearIdleDetachTimer(runtime, parsedKey.tabId);
      const inflight = runtime.mountingByTabKey.get(options.tabKey!);
      if (inflight) return await inflight;
      const existingTab = this.options.browser.getTab(options.tabKey!);
      if (existingTab?.hasPage) return existingTab;
      const page = await this.resolveOrAttachPageForTab(runtime, context, parsedKey.tabId);
      if (!page) return undefined;
      return await this.mountExternalPage(runtime, parsedKey.tabId, page, {
        ...options.tabInit,
        createdByAgent: false,
      });
    }

    // 2. Reuse the active shared tab unless `--new` was requested.
    if (!options.newTab) {
      const preferred =
        runtime.conn.listSharedTabs().find((t) => t.active) ?? runtime.conn.listSharedTabs()[0];
      if (preferred) {
        this.clearIdleDetachTimer(runtime, preferred.tabId);
        const key = formatChromeExtensionTabKey(runtime.conn.instanceId, preferred.tabId);
        const inflight = runtime.mountingByTabKey.get(key);
        if (inflight) return await inflight;
        const existingTab = this.options.browser.getTab(key);
        if (existingTab?.hasPage) return existingTab;
        const page = await this.resolveOrAttachPageForTab(runtime, context, preferred.tabId);
        if (page) {
          return await this.mountExternalPage(runtime, preferred.tabId, page, {
            ...options.tabInit,
            createdByAgent: false,
          });
        }
      }
    }

    // 3. Create a brand-new tab inside Chrome's CodexHost tab group via Playwright `context.newPage()`.
    const page = await context.newPage();
    const tabId = await this.identifyTabIdForPage(runtime, page);
    if (tabId === undefined) {
      await page.close().catch(() => undefined);
      return undefined;
    }
    return await this.mountExternalPage(runtime, tabId, page, {
      ...options.tabInit,
      createdByAgent: true,
    });
  }

  private getDefaultRuntime(): ConnectedExtensionRuntime | undefined {
    const defaultId = this.server.getDefaultInstanceId();
    return defaultId ? this.runtimes.get(defaultId) : undefined;
  }

  private registerRpc(): void {
    const { rpc } = this.options;
    if (!rpc) return;
    rpc.register(CHROME_EXTENSION_STATUS_METHOD, async (args, context) => {
      if (
        args.refreshAppIcon === true &&
        context.auth?.local &&
        context.loopback &&
        !context.relay
      ) {
        await this.refreshAppIcon();
      }
      return this.status();
    });
    rpc.register(CHROME_EXTENSION_REGISTER_METHOD, () => this.registerNativeHost());
    rpc.register(CHROME_EXTENSION_SETUP_METHOD, () => this.runGuidedSetup());
    rpc.register(CHROME_EXTENSION_REVEAL_METHOD, () => this.revealExtensionFolder());
    rpc.register(CHROME_EXTENSION_SET_DEFAULT_METHOD, (args) => {
      const instanceId = typeof args.instanceId === "string" ? args.instanceId : "";
      return this.setDefaultInstance(instanceId);
    });
    rpc.register(CHROME_EXTENSION_SET_IDLE_DETACH_METHOD, (args) => {
      const mode = args.mode;
      if (!isChromeExtensionIdleDetachMode(mode)) return this.status();
      return this.setIdleDetachMode(mode);
    });
    rpc.register(CHROME_EXTENSION_USE_IN_SESSION_METHOD, (args) => {
      const sessionId = typeof args.sessionId === "string" ? args.sessionId : "";
      const url = typeof args.url === "string" ? args.url : undefined;
      return this.useInSession({ sessionId, url });
    });
    rpc.register(CHROME_EXTENSION_PING_METHOD, (args) => {
      const instanceId = typeof args.instanceId === "string" ? args.instanceId : undefined;
      return this.pingInstance(instanceId);
    });
  }

  private emitStatusChanged(): void {
    const snapshot = this.status();
    void this.writeLiveStatusFile(snapshot);
    this.options.events?.emit(CHROME_EXTENSION_CHANGED_EVENT, snapshot);
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  private preferencesPath(): string {
    return join(chromeExtensionHostDir(this.options.dataDirectory), "preferences.json");
  }

  private liveStatusPath(): string {
    return join(chromeExtensionHostDir(this.options.dataDirectory), "live-status.json");
  }

  private async loadPreferences(): Promise<void> {
    if (this.options.initialIdleDetachMode !== undefined) return;
    try {
      const raw = await readFile(this.preferencesPath(), "utf8");
      const parsed = JSON.parse(raw) as { idleDetachMode?: unknown };
      if (isChromeExtensionIdleDetachMode(parsed.idleDetachMode)) {
        this.idleDetachMode = parsed.idleDetachMode;
      }
    } catch {
      // Default preference applies when file does not exist.
    }
  }

  private async savePreferences(): Promise<void> {
    try {
      const dir = chromeExtensionHostDir(this.options.dataDirectory);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(
        this.preferencesPath(),
        JSON.stringify({ idleDetachMode: this.idleDetachMode }, null, 2),
        { encoding: "utf8", mode: 0o600 },
      );
    } catch {
      // Keep in-memory setting authoritative if persistence fails.
    }
  }

  private writeLiveStatusFile(snapshot: ChromeExtensionStatusSnapshot): Promise<void> {
    if (this.closed) return this.liveStatusWriteChain;
    this.liveStatusWriteChain = this.liveStatusWriteChain
      .catch(() => undefined)
      .then(async () => {
        if (this.closed) return;
        try {
          const dir = chromeExtensionHostDir(this.options.dataDirectory);
          await mkdir(dir, { recursive: true, mode: 0o700 });
          if (this.closed) return;
          await writeFile(
            this.liveStatusPath(),
            JSON.stringify({
              connected: snapshot.instances.length > 0,
              browsers: snapshot.instances.map((i) => i.browserName),
              sharedTabCount: snapshot.sharedTabs.length,
              updatedAt: Date.now(),
            }),
            { encoding: "utf8", mode: 0o600 },
          );
        } catch {
          // Ignore transient disk write failures.
        }
      });
    return this.liveStatusWriteChain;
  }

  private clearIdleDetachTimer(runtime: ConnectedExtensionRuntime, tabId: number): void {
    const timer = runtime.idleDetachTimers.get(tabId);
    if (timer !== undefined) {
      clearTimeout(timer);
      runtime.idleDetachTimers.delete(tabId);
    }
  }

  private handleExternalControlState(
    runtime: ConnectedExtensionRuntime,
    tabId: number,
    state: SidebarBrowserControlState,
  ): void {
    const prev = runtime.lastControlModeByTab.get(tabId);
    runtime.lastControlModeByTab.set(tabId, state.mode);
    if (state.mode !== "idle") {
      this.clearIdleDetachTimer(runtime, tabId);
      return;
    }
    if (prev !== undefined && prev !== "idle") {
      this.scheduleIdleDetach(runtime, tabId);
    }
  }

  private scheduleIdleDetach(runtime: ConnectedExtensionRuntime, tabId: number): void {
    this.clearIdleDetachTimer(runtime, tabId);
    const delayMs = resolveChromeExtensionIdleDetachMs(this.idleDetachMode);
    if (delayMs === null) return;
    const timer = setTimeout(() => {
      runtime.idleDetachTimers.delete(tabId);
      void this.detachIdleTab(runtime, tabId);
    }, delayMs);
    timer.unref?.();
    runtime.idleDetachTimers.set(tabId, timer);
  }

  private async detachIdleTab(runtime: ConnectedExtensionRuntime, tabId: number): Promise<void> {
    if (this.closed || !runtime.conn.alive) return;
    const tabKey = formatChromeExtensionTabKey(runtime.conn.instanceId, tabId);
    const tab = this.options.browser.getTab(tabKey);
    if (tab && tab.controlMode !== "idle") return;

    runtime.overlaysByTabKey.get(tabKey)?.dispose();
    runtime.overlaysByTabKey.delete(tabKey);
    runtime.pagesByTabId.delete(tabId);
    await this.options.browser.closeTab(tabKey).catch(() => undefined);
    await runtime.relay.detachTabForIdle(tabId);
    this.emitStatusChanged();
  }

  private async handleConnect(conn: ChromeExtensionConnection): Promise<void> {
    if (this.closed) return;
    const previous = this.runtimes.get(conn.instanceId);
    if (previous) {
      this.runtimes.delete(conn.instanceId);
      await this.teardownRuntime(previous);
    }

    if (!conn.alive || this.closed) return;
    const relay = new ChromeExtensionCdpRelay(conn);
    await relay.start();
    if (this.closed || this.server.getConnection(conn.instanceId) !== conn) {
      await relay.close();
      return;
    }
    const runtime: ConnectedExtensionRuntime = {
      conn,
      relay,
      pagesByTabId: new Map(),
      tabIdByPage: new WeakMap(),
      overlaysByTabKey: new Map(),
      mountingByTabKey: new Map(),
      idleDetachTimers: new Map(),
      lastControlModeByTab: new Map(),
    };
    this.runtimes.set(conn.instanceId, runtime);
    if (this.webAppUrl) {
      conn.notify("bridge.syncState", { webAppUrl: this.webAppUrl });
    }
    void this.refreshAppIcon();
    this.emitStatusChanged();

    // Eagerly mount any tabs already shared in the Chrome profile so `browser tabs` lists them.
    if (conn.listSharedTabs().length > 0) {
      void this.syncMountedTabs(runtime).catch(() => undefined);
    }
  }

  private async handleDisconnect(conn: ChromeExtensionConnection): Promise<void> {
    const runtime = this.runtimes.get(conn.instanceId);
    if (runtime?.conn === conn) {
      this.runtimes.delete(conn.instanceId);
      await this.teardownRuntime(runtime);
    }
    this.emitStatusChanged();
  }

  private async handleSharedTabsChanged(conn: ChromeExtensionConnection): Promise<void> {
    const runtime = this.runtimes.get(conn.instanceId);
    if (!runtime) return;
    await runtime.relay.syncSharedTabs(conn.listSharedTabs());
    await this.syncMountedTabs(runtime).catch(() => undefined);
    this.emitStatusChanged();
  }

  private handleTabUpdated(conn: ChromeExtensionConnection, tab: ChromeExtensionTabInfo): void {
    const runtime = this.runtimes.get(conn.instanceId);
    runtime?.relay.updateTabMeta(tab);
    this.emitStatusChanged();
  }

  private async handleTabRemoved(conn: ChromeExtensionConnection, tabId: number): Promise<void> {
    const runtime = this.runtimes.get(conn.instanceId);
    if (!runtime) return;
    runtime.relay.handleTabRemoved(tabId);
    runtime.pagesByTabId.delete(tabId);
    const tabKey = formatChromeExtensionTabKey(conn.instanceId, tabId);
    runtime.overlaysByTabKey.get(tabKey)?.dispose();
    runtime.overlaysByTabKey.delete(tabKey);
    await this.options.browser.closeTab(tabKey).catch(() => undefined);
    this.emitStatusChanged();
  }

  private handleUserAction(
    conn: ChromeExtensionConnection,
    action: string,
    data: Record<string, unknown>,
  ): void {
    const tabId = typeof data.tabId === "number" ? data.tabId : undefined;
    if (tabId === undefined) return;
    const tabKey = formatChromeExtensionTabKey(conn.instanceId, tabId);
    if (action === "takeover") this.options.browser.controlTab(tabKey, "takeover");
    else if (action === "handback") this.options.browser.controlTab(tabKey, "handback");
    else if (action === "dismiss") this.options.browser.controlTab(tabKey, "dismiss");
  }

  private async ensurePlaywrightContext(
    runtime: ConnectedExtensionRuntime,
  ): Promise<BrowserContext> {
    if (runtime.context) return runtime.context;
    runtime.connecting ??= (async () => {
      const { chromium } = await import("playwright-core");
      const browser = await chromium.connectOverCDP(runtime.relay.wsEndpoint, {
        timeout: 15_000,
      });
      const context = browser.contexts()[0];
      if (!context) {
        await browser.close().catch(() => undefined);
        throw new Error("Playwright connectOverCDP returned no default BrowserContext.");
      }
      runtime.browser = browser;
      runtime.context = context;
      this.wireContextPages(runtime, context);
      browser.on("disconnected", () => {
        if (runtime.browser === browser) {
          runtime.browser = undefined;
          runtime.context = undefined;
        }
      });
      return context;
    })().finally(() => {
      runtime.connecting = undefined;
    });
    return runtime.connecting;
  }

  private wireContextPages(runtime: ConnectedExtensionRuntime, context: BrowserContext): void {
    const registerPage = (page: Page) => {
      void this.identifyTabIdForPage(runtime, page).then(async (tabId) => {
        if (tabId === undefined || this.closed) return;
        const tabKey = formatChromeExtensionTabKey(runtime.conn.instanceId, tabId);
        if (this.options.browser.getTab(tabKey)?.hasPage) return;
        await this.mountExternalPage(runtime, tabId, page, {
          collabTab: true,
          createdByAgent: false,
        }).catch(() => undefined);
      });
    };
    for (const page of context.pages()) registerPage(page);
    context.on("page", registerPage);
  }

  private async identifyTabIdForPage(
    runtime: ConnectedExtensionRuntime,
    page: Page,
  ): Promise<number | undefined> {
    const known = runtime.tabIdByPage.get(page);
    if (known !== undefined) return known;
    try {
      const cdp = await page.context().newCDPSession(page);
      try {
        const info = (await cdp.send("Target.getTargetInfo")) as {
          targetInfo?: { targetId?: string };
        };
        const targetId = info.targetInfo?.targetId;
        if (targetId) {
          for (const tab of runtime.conn.listSharedTabs()) {
            if (runtime.relay.getTargetIdForTab(tab.tabId) === targetId) {
              runtime.pagesByTabId.set(tab.tabId, page);
              runtime.tabIdByPage.set(page, tab.tabId);
              return tab.tabId;
            }
          }
        }
      } finally {
        await cdp.detach().catch(() => undefined);
      }
    } catch {
      // Fallback: match the only unmapped shared tab if unambiguous.
    }
    const unmapped = runtime.conn
      .listSharedTabs()
      .filter((tab) => !runtime.pagesByTabId.has(tab.tabId));
    if (unmapped.length === 1 && unmapped[0]) {
      runtime.pagesByTabId.set(unmapped[0].tabId, page);
      runtime.tabIdByPage.set(page, unmapped[0].tabId);
      return unmapped[0].tabId;
    }
    return undefined;
  }

  private async resolveOrAttachPageForTab(
    runtime: ConnectedExtensionRuntime,
    context: BrowserContext,
    tabId: number,
  ): Promise<Page | undefined> {
    const existing = runtime.pagesByTabId.get(tabId);
    if (existing && !existing.isClosed()) return existing;
    await runtime.relay.syncSharedTabs(runtime.conn.listSharedTabs());
    const findExisting = async (): Promise<Page | undefined> => {
      for (const page of context.pages()) {
        const id = await this.identifyTabIdForPage(runtime, page);
        if (id === tabId && !page.isClosed()) return page;
      }
      return undefined;
    };
    const immediate = await findExisting();
    if (immediate) return immediate;

    return await new Promise<Page | undefined>((resolvePage) => {
      const timer = setTimeout(() => {
        context.off("page", onPage);
        void findExisting().then(resolvePage);
      }, 3_000);
      timer.unref?.();
      const onPage = (page: Page) => {
        void this.identifyTabIdForPage(runtime, page).then((id) => {
          if (id === tabId && !page.isClosed()) {
            clearTimeout(timer);
            context.off("page", onPage);
            resolvePage(page);
          }
        });
      };
      context.on("page", onPage);
    });
  }

  private async syncMountedTabs(runtime: ConnectedExtensionRuntime): Promise<void> {
    const sharedTabs = runtime.conn.listSharedTabs();
    const sharedIds = new Set(sharedTabs.map((t) => t.tabId));

    // Unmount tabs that are no longer shared.
    for (const [tabId] of [...runtime.pagesByTabId]) {
      if (!sharedIds.has(tabId)) {
        runtime.pagesByTabId.delete(tabId);
        const tabKey = formatChromeExtensionTabKey(runtime.conn.instanceId, tabId);
        runtime.overlaysByTabKey.get(tabKey)?.dispose();
        runtime.overlaysByTabKey.delete(tabKey);
        await this.options.browser.closeTab(tabKey).catch(() => undefined);
      }
    }

    if (sharedTabs.length === 0) return;
    const context = await this.ensurePlaywrightContext(runtime);
    for (const tab of sharedTabs) {
      const tabKey = formatChromeExtensionTabKey(runtime.conn.instanceId, tab.tabId);
      if (this.options.browser.getTab(tabKey)?.hasPage) continue;
      const page = await this.resolveOrAttachPageForTab(runtime, context, tab.tabId);
      if (page) {
        await this.mountExternalPage(runtime, tab.tabId, page, {
          collabTab: true,
          createdByAgent: false,
        }).catch(() => undefined);
      }
    }
  }

  private async mountExternalPage(
    runtime: ConnectedExtensionRuntime,
    tabId: number,
    page: Page,
    tabInit?: Pick<
      SidebarBrowserTabOptions,
      "collabTab" | "createdByAgent" | "boundThreadId" | "boundAgentLabel" | "originHostId"
    >,
  ): Promise<SidebarBrowserTab | undefined> {
    if (this.closed || !runtime.conn.alive) return undefined;
    const tabKey = formatChromeExtensionTabKey(runtime.conn.instanceId, tabId);
    const inflight = runtime.mountingByTabKey.get(tabKey);
    if (inflight) return await inflight;
    const existing = this.options.browser.getTab(tabKey);
    if (existing?.hasPage) return existing;

    const task = (async () => {
      let overlay: ChromeTabOverlayController | undefined;
      const tab = await this.options.browser.attachExternalPage(tabKey, page, {
        collabTab: true,
        ...tabInit,
        // Never close a real user Chrome tab on local detach/idle cleanup; explicit `tabs.close` handles closing.
        closeExternalPageOnClose: false,
        onControlStateChange: (state) => {
          overlay?.update(state);
          this.handleExternalControlState(runtime, tabId, state);
        },
      });
      if (!tab) return undefined;

      try {
        const overlayCdp = await page.context().newCDPSession(page);
        overlay = new ChromeTabOverlayController(overlayCdp, (action) => {
          this.options.browser.controlTab(tabKey, action);
        });
        runtime.overlaysByTabKey.set(tabKey, overlay);
        page.once("close", () => {
          overlay?.dispose();
          runtime.overlaysByTabKey.delete(tabKey);
          runtime.pagesByTabId.delete(tabId);
        });
      } catch {
        // Overlay is best-effort; core Playwright control remains fully functional without it.
      }

      return tab;
    })().finally(() => {
      runtime.mountingByTabKey.delete(tabKey);
    });
    runtime.mountingByTabKey.set(tabKey, task);
    return await task;
  }

  private async teardownRuntime(runtime: ConnectedExtensionRuntime): Promise<void> {
    for (const timer of runtime.idleDetachTimers.values()) clearTimeout(timer);
    runtime.idleDetachTimers.clear();
    runtime.lastControlModeByTab.clear();
    // Release every old tab key before yielding to a replacement connection.
    const closing = [...runtime.overlaysByTabKey].map(([tabKey, overlay]) => {
      overlay.dispose();
      return this.options.browser.closeTab(tabKey).catch(() => undefined);
    });
    await Promise.all(closing);
    runtime.overlaysByTabKey.clear();
    runtime.pagesByTabId.clear();
    await runtime.relay.close().catch(() => undefined);
    await runtime.browser?.close().catch(() => undefined);
    runtime.browser = undefined;
    runtime.context = undefined;
  }
}
