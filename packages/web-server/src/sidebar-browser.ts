/**
 * Sidebar browser host: one persistent Chrome profile on the CodexHost machine whose tabs are
 * streamed to Web viewers. Logins persist in the profile like an ordinary browser on that machine.
 *
 * Tabs are keyed by the viewer's sidebar tab, survive viewer disconnects for a grace period so a
 * reload or a phone switching networks reattaches, and the browser exits when no tab remains.
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { dirname, join } from "node:path";
import type { Duplex } from "node:stream";

import type { BrowserContext, Page } from "playwright-core";
import { WebSocketServer, type WebSocket } from "ws";
import {
  SIDEBAR_BROWSER_MAX_URL_LENGTH,
  SIDEBAR_BROWSER_TAB_PARAM,
  isSidebarBrowserTabKey,
  type SidebarBrowserCollabTabSummary,
  type SidebarBrowserControlAction,
  type SidebarBrowserControlState,
  type SidebarBrowserCookieInput,
} from "@codexhost/shared-contracts/sidebar-browser";

import {
  DEFAULT_SIDEBAR_BROWSER_QUALITY,
  SidebarBrowserTab,
  type BrowserHandbackResumePayload,
  type SidebarBrowserQuality,
  type SidebarBrowserTabOptions,
} from "./sidebar-browser-tab.ts";

import type { AccessAuth } from "./auth.ts";
import type { RequestTrust } from "./request-trust.ts";
import {
  MAX_PENDING_CLEAR_SITES,
  PENDING_COOKIE_CLEARS_FILE,
  domainRegExpForSite,
  normalizeCookieSite,
  readPendingCookieClears,
  toPlaywrightCookie,
  writePendingCookieClears,
  type PlaywrightCookieInput,
} from "./sidebar-browser-cookies.ts";
import type { SidebarBrowserDirect } from "./sidebar-browser-direct.ts";
import { SidebarBrowserDownloads } from "./sidebar-browser-downloads.ts";
import { SidebarBrowserFrameTotals } from "./sidebar-browser-frame-totals.ts";
import { createPeerContext } from "./peer-browser-context.ts";
import type { PeerPortForwardClient } from "./peer-port-forward-client.ts";
import { sidebarBrowserCandidates } from "./sidebar-browser-candidates.ts";
import { resolveTabArtifactsDirectory } from "./sidebar-browser-diagnostics.ts";
import {
  installPasskeySuppressionScript,
  type AdoptedPopupTabEvent,
} from "./sidebar-browser-popup.ts";

const MAX_TABS = 12;
/** A tab without viewers keeps its page this long, so reloads and network switches reattach. */
const DETACHED_TAB_MS = 5 * 60_000;
/** The browser process exits once no tab has existed for this long. */
const IDLE_BROWSER_MS = 60_000;
const SWEEP_MS = 15_000;
/** Remember self-closed tabs briefly so late viewer attaches close cleanly instead of spawning a blank tab. */
const RECENTLY_CLOSED_TAB_MS = 60_000;
/** Cap rapid popup bursts from a single opener tab to prevent malicious popup floods. */
const POPUP_BURST_LIMIT = 4;
const POPUP_BURST_WINDOW_MS = 2_000;
const MAX_PENDING_COOKIE_SITES = 64;
const MAX_PENDING_COOKIE_BYTES = 4 * 1024 * 1024;

export interface SidebarBrowserOptions {
  /** Persistent profile directory owned by the Web server. */
  readonly profileDirectory: string;
  readonly peerForward?: PeerPortForwardClient;
  /** Directory storing per-tab snapshots, console/network NDJSON logs, and screenshots. */
  readonly artifactsDirectory?: string;
  /** Controlled temporary directory storing files downloaded by streamed pages. */
  readonly downloadsDirectory?: string;
  readonly quality?: Partial<SidebarBrowserQuality>;
  readonly direct?: SidebarBrowserDirect;
  /** Inter-command thinking hold duration in milliseconds before returning to `idle`. */
  readonly thinkingHoldMs?: number;
  /** Optional wake-up callback fired once when user handback consumes a resume token. */
  readonly onHandbackResume?: (payload: BrowserHandbackResumePayload) => Promise<void> | void;
  /** Injectable wall-clock provider for deterministic lifecycle tests. */
  readonly now?: () => number;
  /** Injectable persistent-context launcher for deterministic unit tests. */
  readonly launchContext?: () => Promise<BrowserContext>;
}

export class SidebarBrowser {
  private readonly frameTotals = new SidebarBrowserFrameTotals();
  private readonly tabs = new Map<string, SidebarBrowserTab>();
  private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  private readonly alive = new WeakSet<WebSocket>();
  private readonly quality: SidebarBrowserQuality;
  private readonly artifactsRoot: string;
  readonly downloads: SidebarBrowserDownloads;
  private readonly nowFn: () => number;
  private readonly collabListeners = new Set<(tabs: SidebarBrowserCollabTabSummary[]) => void>();
  private readonly popupAdoptedListeners = new Set<(event: AdoptedPopupTabEvent) => void>();
  private readonly pendingPopupChecks = new Set<Promise<void>>();
  private readonly popupTimestamps = new WeakMap<SidebarBrowserTab, number[]>();
  private readonly recentlyClosedTabs = new Map<string, number>();
  private context: Promise<BrowserContext> | undefined;
  private readonly peerContexts = new Map<string, Promise<BrowserContext>>();
  private readonly peerOwners = new WeakMap<SidebarBrowserTab, string>();
  private readonly pendingCookies = new Map<string, SidebarBrowserCookieInput[]>();
  private readonly pendingClears: Set<string>;
  private readonly pendingReplaceClears = new Set<string>();
  private readonly pendingClearsPath: string;
  private pendingCookieBytes = 0;
  private retryLaunchAt = 0;
  /** Ordinary Chrome user agent learned by the last launch, so the next one starts with it. */
  private userAgent: string | undefined;
  private idleSince: number;
  private readonly sweeper: ReturnType<typeof setInterval>;
  private closed = false;

  async available(): Promise<boolean> {
    if (this.nowFn() < this.retryLaunchAt && !this.context) return false;
    return this.browser().then(
      () => true,
      () => false,
    );
  }

  /**
   * Synchronize imported site cookies into the collaborative browser context.
   * When the browser process is not running, cookies are staged by site and injected once on the
   * next launch without cold-starting Chrome prematurely.
   */
  async syncCookies(
    sites: readonly string[],
    cookies: readonly SidebarBrowserCookieInput[],
    options?: { readonly replace?: boolean },
  ): Promise<{
    mode: "applied" | "staged";
    appliedCount: number;
    stagedCount: number;
    skippedCount: number;
  }> {
    const replace = options?.replace === true;
    const bySite = new Map<string, SidebarBrowserCookieInput[]>();
    for (const rawSite of sites) {
      const normalized = normalizeCookieSite(rawSite);
      if (normalized) bySite.set(normalized, []);
    }
    for (const cookie of cookies) {
      const normalized = normalizeCookieSite(cookie.site);
      let list = bySite.get(normalized);
      if (!list) {
        list = [];
        bySite.set(normalized, list);
      }
      list.push(cookie);
    }

    const stageAll = () => {
      const staged = this.stageReplacement(bySite, replace);
      return {
        mode: "staged" as const,
        appliedCount: 0,
        stagedCount: staged.stagedCount,
        skippedCount: Math.max(0, cookies.length - staged.stagedCount),
      };
    };

    const activeContext = this.context;
    if (activeContext === undefined) {
      return stageAll();
    }

    let context: BrowserContext;
    try {
      context = await activeContext;
    } catch {
      return stageAll();
    }

    const nowSec = Math.floor(this.nowFn() / 1000);
    let appliedCount = 0;
    let stagedCount = 0;
    let skippedCount = 0;
    let hasDeferred = false;
    for (const [site, siteCookies] of bySite) {
      if (replace || this.pendingClears.has(site) || this.pendingReplaceClears.has(site)) {
        try {
          await context.clearCookies({ domain: domainRegExpForSite(site) });
          this.deletePendingClear(site);
          this.pendingReplaceClears.delete(site);
          this.deletePendingSite(site);
        } catch {
          // Keep the full replacement staged in memory (without persisting replace:true clears to
          // disk) so we never mix old auth cookies with newly injected cookies or drop them later.
          const deferred = this.stageReplacement(new Map([[site, siteCookies]]), replace);
          stagedCount += deferred.stagedCount;
          skippedCount += deferred.skippedCount;
          hasDeferred = true;
          continue;
        }
      }
      const result = await this.injectSiteCookies(context, siteCookies, nowSec);
      appliedCount += result.applied;
      skippedCount += result.skipped;
    }
    return {
      mode: hasDeferred ? "staged" : "applied",
      appliedCount,
      stagedCount,
      skippedCount,
    };
  }

  /**
   * Remove staged and live collaborative-browser cookies for a registrable site.
   * When Chrome is not running (e.g. after idle exit), records a domain-only pending clear so
   * already-persisted cookies in the profile are wiped on the next launch without cold-starting.
   */
  async clearSiteCookies(
    rawSite: string,
  ): Promise<{ clearedLive: boolean; removedStaged: boolean }> {
    const site = normalizeCookieSite(rawSite);
    if (!site) return { clearedLive: false, removedStaged: false };
    const removedCookies = this.deletePendingSite(site);
    const removedReplaceClear = this.pendingReplaceClears.delete(site);
    const removedStaged = removedCookies || removedReplaceClear;
    const activeContext = this.context;
    if (activeContext === undefined) {
      this.addPendingClear(site);
      return { clearedLive: false, removedStaged };
    }
    try {
      const context = await activeContext;
      await context.clearCookies({ domain: domainRegExpForSite(site) });
      this.deletePendingClear(site);
      return { clearedLive: true, removedStaged };
    } catch {
      this.addPendingClear(site);
      return { clearedLive: false, removedStaged };
    }
  }

  private addPendingClear(site: string): void {
    if (this.pendingClears.has(site)) return;
    while (this.pendingClears.size >= MAX_PENDING_CLEAR_SITES) {
      const oldest = this.pendingClears.values().next().value;
      if (oldest === undefined) break;
      this.pendingClears.delete(oldest);
    }
    this.pendingClears.add(site);
    writePendingCookieClears(this.pendingClearsPath, this.pendingClears);
  }

  private deletePendingClear(site: string): boolean {
    if (!this.pendingClears.delete(site)) return false;
    writePendingCookieClears(this.pendingClearsPath, this.pendingClears);
    return true;
  }

  private addPendingReplaceClear(site: string): void {
    if (this.pendingReplaceClears.has(site)) return;
    while (this.pendingReplaceClears.size >= MAX_PENDING_CLEAR_SITES) {
      const oldest = this.pendingReplaceClears.values().next().value;
      if (oldest === undefined) break;
      this.pendingReplaceClears.delete(oldest);
    }
    this.pendingReplaceClears.add(site);
  }

  private stageReplacement(
    bySite: Map<string, SidebarBrowserCookieInput[]>,
    replace: boolean,
  ): { stagedCount: number; skippedCount: number } {
    let stagedCount = 0;
    let skippedCount = 0;
    for (const [site, incoming] of bySite) {
      if (incoming.length === 0) {
        this.deletePendingSite(site);
        if (replace) this.addPendingReplaceClear(site);
        continue;
      }
      const estimatedBytes = estimateCookiesBytes(incoming);
      if (estimatedBytes > MAX_PENDING_COOKIE_BYTES) {
        skippedCount += incoming.length;
        continue;
      }
      this.deletePendingSite(site);
      while (
        (this.pendingCookies.size >= MAX_PENDING_COOKIE_SITES ||
          this.pendingCookieBytes + estimatedBytes > MAX_PENDING_COOKIE_BYTES) &&
        this.pendingCookies.size > 0
      ) {
        const oldestKey = this.pendingCookies.keys().next().value;
        if (oldestKey === undefined) break;
        this.deletePendingSite(oldestKey);
        this.pendingReplaceClears.delete(oldestKey);
      }
      this.pendingCookies.set(site, [...incoming]);
      this.pendingCookieBytes += estimatedBytes;
      if (replace) this.addPendingReplaceClear(site);
      stagedCount += incoming.length;
    }
    return { stagedCount, skippedCount };
  }

  private deletePendingSite(site: string): boolean {
    const existing = this.pendingCookies.get(site);
    if (!existing) return false;
    this.pendingCookies.delete(site);
    this.pendingCookieBytes = Math.max(0, this.pendingCookieBytes - estimateCookiesBytes(existing));
    return true;
  }

  private async flushPendingCookies(context: BrowserContext): Promise<void> {
    // Always run pending clears BEFORE staged injections so a site cleared or replaced while
    // Chrome was stopped wipes old persisted cookies first and then applies the fresh import.
    const failedClearSites = new Set<string>();
    const pendingClearSites = new Set<string>([
      ...this.pendingClears,
      ...this.pendingReplaceClears,
    ]);
    if (pendingClearSites.size > 0) {
      let persistedDirty = false;
      for (const site of pendingClearSites) {
        try {
          await context.clearCookies({ domain: domainRegExpForSite(site) });
          if (this.pendingClears.delete(site)) persistedDirty = true;
          this.pendingReplaceClears.delete(site);
        } catch {
          failedClearSites.add(site);
        }
      }
      if (persistedDirty) {
        writePendingCookieClears(this.pendingClearsPath, this.pendingClears);
      }
    }
    if (this.pendingCookies.size === 0) return;
    const batches: SidebarBrowserCookieInput[][] = [];
    for (const [site, batch] of [...this.pendingCookies.entries()]) {
      if (failedClearSites.has(site)) continue;
      this.deletePendingSite(site);
      batches.push(batch);
    }
    const nowSec = Math.floor(this.nowFn() / 1000);
    for (const batch of batches) {
      await this.injectSiteCookies(context, batch, nowSec);
    }
  }

  private async injectSiteCookies(
    context: BrowserContext,
    siteCookies: readonly SidebarBrowserCookieInput[],
    nowSec: number,
  ): Promise<{ applied: number; skipped: number }> {
    const mapped: PlaywrightCookieInput[] = [];
    let skipped = 0;
    for (const cookie of siteCookies) {
      const converted = toPlaywrightCookie(cookie, nowSec);
      if (converted === null) {
        skipped += 1;
        continue;
      }
      mapped.push(converted);
    }
    if (mapped.length === 0) return { applied: 0, skipped };
    try {
      await context.addCookies(mapped);
      return { applied: mapped.length, skipped };
    } catch {
      let applied = 0;
      for (const cookie of mapped) {
        try {
          await context.addCookies([cookie]);
          applied += 1;
        } catch {
          skipped += 1;
        }
      }
      return { applied, skipped };
    }
  }

  private async peerContext(id: string): Promise<BrowserContext> {
    const base = await this.browser();
    const existing = this.peerContexts.get(id);
    if (existing) return existing;
    if (!this.options.peerForward) throw Error("Peer browser unavailable");
    const pending = createPeerContext(base, id, this.options.peerForward);
    this.peerContexts.set(id, pending);
    const forget = () => {
      if (this.peerContexts.get(id) === pending) this.peerContexts.delete(id);
    };
    pending.then((context) => {
      context.once("close", forget);
      context.on("page", (page) => this.trackPopup(page));
    }, forget);
    return pending;
  }

  constructor(private readonly options: SidebarBrowserOptions) {
    this.nowFn = options.now ?? (() => Date.now());
    this.idleSince = this.nowFn();
    this.pendingClearsPath = join(options.profileDirectory, PENDING_COOKIE_CLEARS_FILE);
    this.pendingClears = readPendingCookieClears(this.pendingClearsPath);
    this.artifactsRoot =
      options.artifactsDirectory ?? join(dirname(options.profileDirectory), "browser-artifacts");
    this.downloads = new SidebarBrowserDownloads({
      rootDirectory:
        options.downloadsDirectory ?? join(dirname(options.profileDirectory), "browser-downloads"),
      now: this.nowFn,
    });
    this.quality = { ...DEFAULT_SIDEBAR_BROWSER_QUALITY, ...options.quality };
    this.sweeper = setInterval(() => {
      void this.sweep();
    }, SWEEP_MS);
    this.sweeper.unref();
  }

  onCollabChanged(listener: (tabs: SidebarBrowserCollabTabSummary[]) => void): () => void {
    this.collabListeners.add(listener);
    return () => {
      this.collabListeners.delete(listener);
    };
  }

  onPopupAdopted(listener: (event: AdoptedPopupTabEvent) => void): () => void {
    this.popupAdoptedListeners.add(listener);
    return () => {
      this.popupAdoptedListeners.delete(listener);
    };
  }

  async waitForPendingPopups(timeoutMs = 1_500): Promise<void> {
    if (this.pendingPopupChecks.size === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled([...this.pendingPopupChecks]),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, Math.max(0, timeoutMs));
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  getTab(key: string): SidebarBrowserTab | undefined {
    return this.tabs.get(key);
  }

  /** List collaborative tabs for sidebar chrome and chat takeover bars. */
  listCollabTabSummaries(): SidebarBrowserCollabTabSummary[] {
    const summaries: SidebarBrowserCollabTabSummary[] = [];
    for (const tab of this.tabs.values()) {
      if (tab.isCollabTab) summaries.push(tab.summary());
    }
    return summaries;
  }

  /** List all collaborative and live streaming tabs visible to Agent `browser tabs`. */
  listAllTabSummaries(): SidebarBrowserCollabTabSummary[] {
    const summaries: SidebarBrowserCollabTabSummary[] = [];
    for (const tab of this.tabs.values()) {
      if (tab.isCollabTab || tab.hasPage) summaries.push(tab.summary());
    }
    return summaries;
  }

  /** The storage and network partition is immutable even when a tab changes control. */
  peerTab(hostId: string, key: string): SidebarBrowserTab | undefined {
    const tab = this.tabs.get(key);
    return tab && this.peerOwners.get(tab) === hostId ? tab : undefined;
  }

  createPeerTab(
    hostId: string,
    key: string,
    init: Parameters<SidebarBrowser["createOrGetTab"]>[1],
  ): SidebarBrowserTab | undefined {
    if (this.tabs.has(key)) return undefined;
    return this.createTab(key, init, hostId);
  }

  /** Attach an externally owned Playwright page (e.g. a shared Chrome extension tab). */
  async attachExternalPage(
    key: string,
    page: Page,
    tabInit?: Pick<
      SidebarBrowserTabOptions,
      | "collabTab"
      | "createdByAgent"
      | "boundThreadId"
      | "boundAgentLabel"
      | "originHostId"
      | "closeExternalPageOnClose"
      | "onControlStateChange"
    >,
  ): Promise<SidebarBrowserTab | undefined> {
    const existing = this.tabs.get(key);
    if (existing?.hasPage) return existing;
    if (existing !== undefined) {
      this.tabs.delete(key);
      await existing.close().catch(() => undefined);
    }
    const tab = this.createTab(key, {
      collabTab: true,
      ...tabInit,
      externalPage: true,
    });
    if (tab === undefined) return undefined;
    try {
      await tab.adoptPage(page);
      if (tab.isCollabTab) this.emitCollabChanged();
      return tab;
    } catch {
      if (this.tabs.get(key) === tab) {
        this.tabs.delete(key);
        await tab.close().catch(() => undefined);
        if (tab.isCollabTab) this.emitCollabChanged();
      }
      return undefined;
    }
  }

  /** Create or fetch a collaborative tab while enforcing MAX_TABS protection invariants. */
  createOrGetTab(
    key: string,
    tabInit?: Pick<
      SidebarBrowserTabOptions,
      "collabTab" | "createdByAgent" | "boundThreadId" | "boundAgentLabel" | "originHostId"
    >,
  ): SidebarBrowserTab | undefined {
    const existing = this.tabs.get(key);
    if (existing !== undefined) {
      if (tabInit?.collabTab) {
        existing.bindCollab({
          ...(tabInit.boundThreadId === undefined ? {} : { threadId: tabInit.boundThreadId }),
          ...(tabInit.boundAgentLabel === undefined ? {} : { agentLabel: tabInit.boundAgentLabel }),
          ...(tabInit.originHostId === undefined ? {} : { originHostId: tabInit.originHostId }),
        });
      }
      return existing;
    }
    return this.createTab(key, tabInit);
  }

  /** Execute `takeover`, `handback`, or `dismiss` on a tab via RPC/chat controls. */
  controlTab(
    tabKey: string,
    action: SidebarBrowserControlAction,
  ): SidebarBrowserControlState | undefined {
    const tab = this.tabs.get(tabKey);
    if (tab === undefined) return undefined;
    if (action === "takeover") return tab.takeover("manual_button");
    if (action === "dismiss") return tab.dismiss();
    return tab.handback();
  }

  notifyThreadActivity(threadId: string): void {
    for (const tab of this.tabs.values()) tab.refreshThinkingHold(threadId);
  }

  /** Settle any inter-command thinking hold on tabs bound to a finished/stopped thread turn. */
  notifyThreadTurnSettled(threadId: string): number {
    let settled = 0;
    for (const tab of this.tabs.values()) {
      if (tab.settleThinkingHold(threadId)) settled += 1;
    }
    return settled;
  }

  /** Implicitly hand back `user_control` or `awaiting_user` on tabs bound to a thread when a new turn starts. */
  notifyThreadTurnStarted(threadId: string): number {
    let handedBack = 0;
    for (const tab of this.tabs.values()) {
      if (tab.handbackOnTurnStart(threadId)) handedBack += 1;
    }
    return handedBack;
  }

  /** Invalidate thinking holds, `awaiting_user`, and resume tokens when a thread is closed/deleted/archived. */
  notifyThreadClosed(threadId: string): number {
    let updated = 0;
    for (const tab of this.tabs.values()) {
      if (tab.invalidateThreadControl(threadId)) updated += 1;
    }
    return updated;
  }

  /** Close and remove one tab explicitly. */
  async closeTab(tabKey: string): Promise<boolean> {
    const tab = this.tabs.get(tabKey);
    if (tab === undefined) return false;
    this.tabs.delete(tabKey);
    await tab.close();
    this.emitCollabChanged();
    return true;
  }

  /**
   * Close temporary tabs created by a finished/archived Thread when no viewers are attached.
   * User-opened tabs (`createdByAgent === false`) are never closed automatically.
   */
  async cleanupThreadTabs(threadId: string): Promise<string[]> {
    const closedKeys: string[] = [];
    for (const tab of [...this.tabs.values()]) {
      const meta = tab.collabMeta;
      if (meta.createdByAgent && meta.boundThreadId === threadId && tab.viewerCount === 0) {
        this.tabs.delete(tab.key);
        await tab.close();
        closedKeys.push(tab.key);
      }
    }
    if (closedKeys.length > 0) this.emitCollabChanged();
    return closedKeys;
  }

  /** Run one lifecycle sweep immediately (also used in deterministic tests). */
  async sweepNow(): Promise<void> {
    await this.sweep();
  }

  /** Admit a same-origin upgrade and route it using the same tab key. */
  upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    trust: RequestTrust,
    auth?: AccessAuth,
  ): void {
    const key = new URL(request.url ?? "/", "http://local").searchParams.get(
      SIDEBAR_BROWSER_TAB_PARAM,
    );
    const credential = auth?.admitUpgrade(request, socket, key !== null);
    if (auth !== undefined && credential === undefined) return;
    const direct = this.options.direct;
    const attachDirect =
      key === null && direct && credential !== undefined
        ? (ws: WebSocket) => direct.attach(ws, credential, trust.offersSidebarDirect(request))
        : undefined;
    if (this.closed || (key === null ? attachDirect === undefined : !isSidebarBrowserTabKey(key))) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }
    this.sockets.handleUpgrade(request, socket, head, (ws) => {
      this.alive.add(ws);
      ws.on("pong", () => this.alive.add(ws));
      if (key === null) {
        attachDirect?.(ws);
        return;
      }
      if (!this.tabs.has(key) && this.isRecentlyClosed(key)) {
        ws.send(JSON.stringify({ type: "closed", reason: "page_closed" }));
        ws.close(1000, "closed");
        return;
      }
      const tab = this.tab(key);
      if (tab === undefined)
        ws.close(
          1013,
          `At most ${String(MAX_TABS)} browser tabs can be open; close one and retry.`,
        );
      else tab.attach(ws, (peer) => this.options.direct?.session(peer, credential));
    });
  }

  /** Attach an authenticated Peer WebSocket to a credential-scoped tab without WebRTC direct binding. */
  attachPeerTabSocket(ws: WebSocket, key: string): boolean {
    if (this.closed || !isSidebarBrowserTabKey(key)) {
      ws.close(1008, "Invalid tab key");
      return false;
    }
    const tab = this.tab(key);
    if (tab === undefined) {
      ws.close(1013, `At most ${String(MAX_TABS)} browser tabs can be open; close one and retry.`);
      return false;
    }
    tab.attach(ws, () => undefined);
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    clearInterval(this.sweeper);
    this.options.direct?.close();
    await Promise.all([...this.tabs.values()].map((tab) => tab.close()));
    this.tabs.clear();
    this.frameTotals.close();
    await this.stopBrowser();
    await this.downloads.close();
  }

  private tab(key: string): SidebarBrowserTab | undefined {
    const existing = this.tabs.get(key);
    if (existing !== undefined) return existing;
    return this.createTab(key);
  }

  private createTab(
    key: string,
    tabInit?: Pick<
      SidebarBrowserTabOptions,
      | "collabTab"
      | "createdByAgent"
      | "boundThreadId"
      | "boundAgentLabel"
      | "originHostId"
      | "initialViewport"
      | "initialDevicePreset"
      | "initialViewportMode"
      | "initialForwardMapping"
      | "externalPage"
      | "closeExternalPageOnClose"
      | "onControlStateChange"
    >,
    peerOwner?: string,
  ): SidebarBrowserTab | undefined {
    const now = this.nowFn();
    if (this.tabs.size >= MAX_TABS) {
      const oldest = [...this.tabs.values()]
        .filter(
          (candidate) =>
            (!peerOwner || this.peerOwners.get(candidate) === peerOwner) &&
            candidate.detachedAt !== undefined &&
            !candidate.isProtected(now),
        )
        .sort((a, b) => (a.detachedAt ?? 0) - (b.detachedAt ?? 0))[0];
      if (oldest !== undefined) {
        this.tabs.delete(oldest.key);
        void oldest.close();
      }
    }
    if (this.tabs.size >= MAX_TABS) return undefined;
    this.recentlyClosedTabs.delete(key);
    const tab = new SidebarBrowserTab(
      key,
      () => (peerOwner ? this.peerContext(peerOwner) : this.browser()),
      this.quality,
      this.frameTotals.add,
      {
        ...tabInit,
        artifactsDirectory: resolveTabArtifactsDirectory(this.artifactsRoot, key),
        downloads: this.downloads,
        onCollabChange: () => this.emitCollabChanged(),
        ...(this.options.onHandbackResume === undefined
          ? {}
          : { onHandbackResume: this.options.onHandbackResume }),
        onPageClosed: () => {
          if (this.tabs.get(key) !== tab) return;
          this.recentlyClosedTabs.set(key, this.nowFn());
          this.tabs.delete(key);
          void tab.close();
          if (tab.isCollabTab) this.emitCollabChanged();
        },
        getDefaultUserAgent: () => this.userAgent,
        ...(this.options.thinkingHoldMs === undefined
          ? {}
          : { thinkingHoldMs: this.options.thinkingHoldMs }),
        now: this.nowFn,
      },
    );
    if (peerOwner) this.peerOwners.set(tab, peerOwner);
    this.tabs.set(key, tab);
    if (tab.isCollabTab) this.emitCollabChanged();
    return tab;
  }

  private emitCollabChanged(): void {
    if (this.collabListeners.size === 0) return;
    const summaries = this.listCollabTabSummaries();
    for (const listener of this.collabListeners) {
      try {
        listener(summaries);
      } catch {
        // Isolate subscriber failures.
      }
    }
  }

  private browser(): Promise<BrowserContext> {
    if (this.closed) return Promise.reject(new Error("The Web server is stopping."));
    const pending = (this.context ??= this.downloads
      .prepareForLaunch()
      .then(() =>
        this.options.launchContext
          ? this.options.launchContext().then((context) => ({ context, userAgent: this.userAgent }))
          : launch(
              this.options.profileDirectory,
              this.downloads.stagingDirectory,
              this.quality.deviceScale,
              this.userAgent,
            ),
      )
      .then(async ({ context, userAgent }) => {
        this.userAgent = userAgent;
        this.retryLaunchAt = 0;
        await this.flushPendingCookies(context);
        context.on("page", (page) => this.trackPopup(page));
        context.on("close", () => {
          if (this.context === pending) this.context = undefined;
        });
        return context;
      }));
    pending.catch(() => {
      if (this.context === pending) {
        this.context = undefined;
        this.retryLaunchAt = this.nowFn() + 30_000;
      }
    });
    return pending;
  }

  private trackPopup(page: Page): void {
    const check = this.popup(page)
      .catch(() => undefined)
      .finally(() => this.pendingPopupChecks.delete(check));
    this.pendingPopupChecks.add(check);
  }

  /**
   * Adopt popups opened by streamed tabs in-place so `window.opener` and one-time
   * payment/OAuth redirect states stay alive, then notify the opener's viewers to attach.
   */
  private async popup(page: Page): Promise<void> {
    const opener = await page.opener();
    if (opener === null) return;
    const openerTab = [...this.tabs.values()].find((candidate) => candidate.owns(opener));
    if (openerTab === undefined) {
      await page.close().catch(() => undefined);
      return;
    }
    if (!this.allowPopupFrom(openerTab)) {
      await page.close().catch(() => undefined);
      return;
    }
    const isCollab = openerTab.isCollabTab;
    const createdByAgent = openerTab.controlMode === "agent_driving";
    const meta = openerTab.collabMeta;
    const newKey = isCollab ? `collab:${randomUUID()}` : `popup:${randomUUID()}`;
    const adoptedTab = this.createTab(
      newKey,
      {
        collabTab: isCollab,
        createdByAgent,
        ...(isCollab && meta.boundThreadId !== undefined
          ? { boundThreadId: meta.boundThreadId }
          : {}),
        ...(isCollab && meta.boundAgentLabel !== undefined
          ? { boundAgentLabel: meta.boundAgentLabel }
          : {}),
        ...(isCollab && meta.originHostId !== undefined ? { originHostId: meta.originHostId } : {}),
        initialViewport: openerTab.currentViewport(),
        initialDevicePreset: openerTab.devicePreset,
        initialViewportMode: openerTab.viewportMode,
        ...(openerTab.urlForwardMapping === undefined
          ? {}
          : { initialForwardMapping: openerTab.urlForwardMapping }),
      },
      this.peerOwners.get(openerTab),
    );
    if (adoptedTab === undefined) {
      await page.close().catch(() => undefined);
      return;
    }
    let viewerNotified = false;
    const notifyViewer = () => {
      if (viewerNotified || this.tabs.get(newKey) !== adoptedTab) return;
      viewerNotified = true;
      const rawUrl = adoptedTab.currentDisplayUrl() ?? page.url();
      const url =
        rawUrl && rawUrl !== "about:blank" && rawUrl.length <= SIDEBAR_BROWSER_MAX_URL_LENGTH
          ? rawUrl
          : "";
      openerTab.openRequested({
        url,
        tabKey: newKey,
        collabTab: adoptedTab.isCollabTab,
        attachOnly: true,
        createdByAgent,
      });
    };
    const ready = adoptedTab
      .adoptPage(page, () => {
        if (adoptedTab.isCollabTab) this.emitCollabChanged();
        notifyViewer();
      })
      .then(() => {
        if (adoptedTab.isCollabTab) this.emitCollabChanged();
        notifyViewer();
      })
      .catch(async () => {
        if (this.tabs.get(newKey) === adoptedTab) {
          this.tabs.delete(newKey);
          await adoptedTab.close().catch(() => undefined);
          if (adoptedTab.isCollabTab) this.emitCollabChanged();
        }
      });
    const event: AdoptedPopupTabEvent = {
      openerTabKey: openerTab.key,
      tabKey: newKey,
      tab: adoptedTab,
      ready,
    };
    for (const listener of this.popupAdoptedListeners) {
      try {
        listener(event);
      } catch {
        // Isolate popup observer failures.
      }
    }
    await ready;
  }

  private allowPopupFrom(openerTab: SidebarBrowserTab): boolean {
    const now = this.nowFn();
    const recent = (this.popupTimestamps.get(openerTab) ?? []).filter(
      (timestamp) => now - timestamp < POPUP_BURST_WINDOW_MS,
    );
    if (recent.length >= POPUP_BURST_LIMIT) {
      this.popupTimestamps.set(openerTab, recent);
      return false;
    }
    recent.push(now);
    this.popupTimestamps.set(openerTab, recent);
    return true;
  }

  private isRecentlyClosed(key: string): boolean {
    const closedAt = this.recentlyClosedTabs.get(key);
    if (closedAt === undefined) return false;
    if (this.nowFn() - closedAt > RECENTLY_CLOSED_TAB_MS) {
      this.recentlyClosedTabs.delete(key);
      return false;
    }
    return true;
  }

  private async sweep(): Promise<void> {
    for (const socket of this.sockets.clients) {
      if (!this.alive.has(socket)) {
        socket.terminate();
        continue;
      }
      this.alive.delete(socket);
      socket.ping();
    }
    const now = this.nowFn();
    let collabChanged = false;
    for (const tab of [...this.tabs.values()]) {
      if (tab.detachedAt === undefined) continue;
      if (tab.isProtected(now)) continue;
      if (!tab.hasPage || now - tab.detachedAt > DETACHED_TAB_MS) {
        this.tabs.delete(tab.key);
        if (tab.isCollabTab) collabChanged = true;
        await tab.close();
      }
    }
    if (collabChanged) this.emitCollabChanged();
    for (const [key, closedAt] of this.recentlyClosedTabs) {
      if (now - closedAt > RECENTLY_CLOSED_TAB_MS) this.recentlyClosedTabs.delete(key);
    }
    await this.downloads.prune();
    for (const [id, context] of this.peerContexts) {
      if ([...this.tabs.values()].some((tab) => this.peerOwners.get(tab) === id)) continue;
      this.peerContexts.delete(id);
      await context.then((ctx) => ctx.close()).catch(() => undefined);
    }
    if (this.tabs.size > 0 || this.context === undefined) this.idleSince = now;
    else if (now - this.idleSince > IDLE_BROWSER_MS) await this.stopBrowser();
  }

  private async stopBrowser(): Promise<void> {
    const peerContexts = [...this.peerContexts.values()];
    this.peerContexts.clear();
    await Promise.all(
      peerContexts.map(async (pending) =>
        (await pending.catch(() => undefined))?.close().catch(() => undefined),
      ),
    );
    const context = this.context;
    this.context = undefined;
    await (await context?.catch(() => undefined))?.close().catch(() => undefined);
    await this.downloads.clearOnBrowserStop();
  }
}

function estimateCookiesBytes(cookies: readonly SidebarBrowserCookieInput[]): number {
  let bytes = 0;
  for (const cookie of cookies) {
    bytes +=
      cookie.site.length +
      cookie.name.length +
      cookie.value.length +
      (cookie.domain?.length ?? 0) +
      (cookie.path?.length ?? 0) +
      (cookie.url?.length ?? 0) +
      64;
  }
  return bytes;
}

/**
 * Launch headless Chrome with a persistent profile: `CODEXHOST_BROWSER_EXECUTABLE`, else the
 * installed Chrome or Edge (then system Chromium on Linux), else a Playwright-managed Chromium.
 * Nothing is downloaded on demand.
 *
 * A person drives this browser, so it presents as ordinary Chrome: sites such as Google answer the
 * headless user agent or `navigator.webdriver` with a bot check. The user agent carries the running
 * version, so a launch that finds a different one than `knownUserAgent` relaunches with it.
 */
async function launch(
  profileDirectory: string,
  downloadsPath: string,
  deviceScale: number,
  knownUserAgent: string | undefined,
): Promise<{ context: BrowserContext; userAgent: string | undefined }> {
  const { chromium } = await import("playwright-core");
  const candidates = sidebarBrowserCandidates();
  let failure: unknown;
  for (const candidate of candidates) {
    const open = (userAgent: string | undefined) =>
      chromium.launchPersistentContext(profileDirectory, {
        ...candidate,
        headless: true,
        viewport: null,
        acceptDownloads: true,
        downloadsPath,
        ...(userAgent === undefined ? {} : { userAgent }),
        args: [
          `--force-device-scale-factor=${String(deviceScale)}`,
          "--window-size=1280,800",
          "--disable-blink-features=AutomationControlled",
        ],
      });
    try {
      let context = await open(knownUserAgent);
      const userAgent = await ordinaryUserAgent(context);
      if (userAgent !== knownUserAgent) {
        await context.close();
        context = await open(userAgent);
      }
      await installPasskeySuppressionScript(context);
      // The profile opens with a blank page that no viewer owns.
      await Promise.all(context.pages().map((page) => page.close()));
      return { context, userAgent };
    } catch (error) {
      failure = error;
    }
  }
  throw new Error(
    `No usable browser on the CodexHost machine: install Chrome, Chromium or Edge, or set CODEXHOST_BROWSER_EXECUTABLE. (${
      failure instanceof Error ? (failure.message.split("\n")[0] ?? "") : String(failure)
    })`,
  );
}

/** The browser's own user agent without the headless marker; page overrides do not change it. */
async function ordinaryUserAgent(context: BrowserContext): Promise<string | undefined> {
  const cdp = await context.browser()?.newBrowserCDPSession();
  if (cdp === undefined) return undefined;
  const { userAgent } = await cdp.send("Browser.getVersion");
  await cdp.detach();
  return userAgent.replace("HeadlessChrome/", "Chrome/");
}
