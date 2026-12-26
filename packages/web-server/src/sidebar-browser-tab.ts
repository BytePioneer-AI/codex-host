/**
 * One sidebar browser tab: a page in the CodexHost machine's browser, streamed to its viewers.
 *
 * Frames come from CDP screencast, which emits only when the page repaints. Every viewer has at
 * most two frames in flight and keeps only the newest pending one, so a slow link drops stale
 * frames instead of queueing them ahead of state.
 */

import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserContext, CDPSession, Page } from "playwright-core";
import type { WebSocket } from "ws";
import type {
  SidebarBrowserDevicePreset,
  SidebarBrowserPendingDialog,
  SidebarBrowserViewportMode,
} from "@codexhost/shared-contracts";
import {
  encodeSidebarBrowserFrameHeader,
  parseSidebarBrowserClientMessage,
  type SidebarBrowserClientMessage,
  type SidebarBrowserCollabTabSummary,
  type SidebarBrowserControlMode,
  type SidebarBrowserControlState,
  type SidebarBrowserServerMessage,
  type SidebarBrowserState,
  type SidebarBrowserTakeoverReason,
} from "@codexhost/shared-contracts/sidebar-browser";

import { SidebarBrowserDelivery } from "./sidebar-browser-delivery.ts";
import {
  SidebarBrowserCast,
  type SidebarBrowserQuality,
  type SidebarBrowserViewport as Viewport,
} from "./sidebar-browser-cast.ts";
import { SidebarBrowserQualitySelection } from "./sidebar-browser-quality.ts";
import { EDITABLE_CHANGE_BINDING, SidebarBrowserEditables } from "./sidebar-browser-input.ts";
import {
  SidebarBrowserInputBatcher,
  type SidebarBrowserInput,
} from "./sidebar-browser-input-batcher.ts";
import { SidebarDirectFrames, type SidebarDirectFrame } from "./sidebar-browser-direct-frames.ts";
import type { SidebarDirectSession } from "./sidebar-browser-direct.ts";
import {
  BrowserDiagnosticsLog,
  resolveTabArtifactsDirectory,
} from "./sidebar-browser-diagnostics.ts";
import { SidebarBrowserDialogManager } from "./sidebar-browser-dialog.ts";
import type { SnapshotMemory } from "./sidebar-browser-observe.ts";
import {
  SidebarBrowserTabControlState,
  type AgentRunSession,
  type CollabTabMetadata,
  type UrlForwardMapping,
} from "./sidebar-browser-control-state.ts";
import { captureTabScreenshotViaCdp } from "./sidebar-browser-popup.ts";
import {
  SidebarBrowserIdleLifecycle,
  formatBrowserError as message,
  hasSpareSlot as hasViewerSpareSlot,
  inFlightBytes,
  waitForStableBrowserFrame,
} from "./sidebar-browser-lifecycle.ts";

export {
  DEFAULT_SIDEBAR_BROWSER_QUALITY,
  type SidebarBrowserQuality,
} from "./sidebar-browser-cast.ts";
export {
  UserTakeoverError,
  type AgentRunSession,
  type CollabTabMetadata,
} from "./sidebar-browser-control-state.ts";

const MAX_IN_FLIGHT_FRAMES = 2;
/** Enough for two typical 2x PNGs; a larger PNG may use the window alone. */
const MAX_IN_FLIGHT_BYTES = 512 * 1024;
const NAVIGATION_TIMEOUT_MS = 30_000;
const TITLE_POLL_MS = 1000;
const DESKTOP_VIEWPORT_MIN_WIDTH = 768;
const COLLAB_AUTO_NARROW_THRESHOLD = 1000;
const COLLAB_AUTO_MIN_DESKTOP_WIDTH = 1280;
const COLLAB_AUTO_MIN_HEIGHT = 600;
const COLLAB_AUTO_MAX_HEIGHT = 2400;
const DEFAULT_COLLAB_DESKTOP_VIEWPORT: Viewport = { width: 1280, height: 800 };
const PHONE_DEVICE_VIEWPORT: Viewport = { width: 390, height: 844 };
const PHONE_DEVICE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

/**
 * Compute collaborative desktop viewport that fills the sidebar container height without
 * squashing narrow sidebars into mobile layouts.
 */
export function computeCollabAutoViewport(viewerViewport: Viewport): Viewport {
  const viewerW = Math.max(1, Math.round(viewerViewport.width));
  const viewerH = Math.max(1, Math.round(viewerViewport.height));
  const logicalW =
    viewerW >= COLLAB_AUTO_NARROW_THRESHOLD
      ? viewerW
      : Math.max(viewerW, COLLAB_AUTO_MIN_DESKTOP_WIDTH);
  const rawH = Math.round((logicalW * viewerH) / viewerW);
  const logicalH = Math.min(COLLAB_AUTO_MAX_HEIGHT, Math.max(COLLAB_AUTO_MIN_HEIGHT, rawH));
  return { width: logicalW, height: logicalH };
}

export interface SidebarBrowserTabOptions {
  readonly artifactsDirectory?: string;
  readonly collabTab?: boolean;
  readonly createdByAgent?: boolean;
  readonly boundThreadId?: string;
  readonly boundAgentLabel?: string;
  readonly originHostId?: string;
  readonly initialViewport?: Viewport;
  readonly initialDevicePreset?: SidebarBrowserDevicePreset;
  readonly initialViewportMode?: SidebarBrowserViewportMode;
  readonly initialForwardMapping?: UrlForwardMapping;
  readonly onCollabChange?: () => void;
  readonly getDefaultUserAgent?: () => string | undefined;
  readonly thinkingHoldMs?: number;
  /** Grace delay before freezing a hidden idle page via CDP WebLifecycleState. */
  readonly hiddenFreezeDelayMs?: number;
  readonly now?: () => number;
}

interface Viewer {
  readonly socket: WebSocket;
  readonly heldKeys: Set<string>;
  readonly heldButtons: Set<"left" | "middle" | "right">;
  visible: boolean;
  viewport?: Viewport;
  readonly inFlight: { sequence: number; bytes: number; via: "direct" | "socket" }[];
  readonly findDirect: (peer: string) => SidebarDirectSession | undefined;
  binding: number;
  direct?: SidebarDirectFrames;
  session?: SidebarDirectSession;
  delivery: SidebarBrowserDelivery;
  pending: SidebarDirectFrame | undefined;
}

interface ScreencastFrame {
  readonly data: string;
  readonly sessionId: number;
}

export class SidebarBrowserTab {
  private page: Page | undefined;
  private cdp: CDPSession | undefined;
  private opening: Promise<Page> | undefined;
  private mainFrame: string | undefined;
  private pageInstanceIdValue: string | undefined;
  private diagnosticsLog: BrowserDiagnosticsLog | undefined;
  private dialogManagerValue: SidebarBrowserDialogManager | undefined;
  private lastSnapshotValue: SnapshotMemory | undefined;
  private readonly viewers = new Set<Viewer>();
  private primaryViewer: Viewer | undefined;
  private viewport: Viewport = { width: 1000, height: 800 };
  private viewportOwner: "viewer" | "agent" = "viewer";
  private viewportModeValue: SidebarBrowserViewportMode = "auto";
  private devicePresetValue: SidebarBrowserDevicePreset = "desktop";
  private touchEmulationActive = false;
  private needsFrameStabilization = false;
  private casting: SidebarBrowserCast | undefined;
  private castUpdates = Promise.resolve();
  private readonly idleLifecycle: SidebarBrowserIdleLifecycle;
  private freshPicture = false;
  private pictureQuality: SidebarBrowserQualitySelection;
  private qualityTimer: ReturnType<typeof setTimeout> | undefined;
  private qualityCheckAt: number | undefined;
  private state: SidebarBrowserState = {
    type: "state",
    url: undefined,
    title: "",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    error: undefined,
  };
  private sentState = "";
  /** `document.title` changes raise no CDP event; titles are re-read while someone is watching. */
  private titlePoll: ReturnType<typeof setInterval> | undefined;
  private sequence = 0;
  private latest: { cast: SidebarBrowserCast; picture: SidebarDirectFrame } | undefined;
  private readonly editables: SidebarBrowserEditables;
  private input: Promise<unknown> = Promise.resolve();
  private readonly inputBatcher = new SidebarBrowserInputBatcher<Viewer, Page>();
  private closed = false;
  /** When the last viewer left; the page is kept for reconnects until the owner sweeps it. */
  detachedAt: number | undefined;
  private readonly control: SidebarBrowserTabControlState;
  private readonly agentHeldKeys = new Set<string>();
  private readonly agentHeldButtons = new Set<"left" | "middle" | "right">();
  private readonly artifactsDir: string;
  private readonly nowFn: () => number;

  constructor(
    readonly key: string,
    private readonly context: () => Promise<BrowserContext>,
    private readonly quality: SidebarBrowserQuality,
    private readonly countFrameBytes: (via: "direct" | "socket", bytes: number) => void = () => {},
    private readonly tabOptions: SidebarBrowserTabOptions = {},
  ) {
    this.nowFn = tabOptions.now ?? (() => Date.now());
    this.idleLifecycle = new SidebarBrowserIdleLifecycle({
      delayMs: tabOptions.hiddenFreezeDelayMs,
      canFreeze: () =>
        !this.closed &&
        this.cdp !== undefined &&
        this.page !== undefined &&
        !this.hasVisibleViewer() &&
        !this.isDrivingForTakeover() &&
        !this.dialogManagerValue?.hasPendingDialog,
      getCdp: () => (this.closed ? undefined : this.cdp),
    });
    this.detachedAt = this.nowFn();
    if (tabOptions.initialViewport !== undefined) {
      this.viewport = {
        width: Math.round(tabOptions.initialViewport.width),
        height: Math.round(tabOptions.initialViewport.height),
      };
    } else if (tabOptions.collabTab === true) {
      this.viewport = { ...DEFAULT_COLLAB_DESKTOP_VIEWPORT };
    }
    if (tabOptions.initialDevicePreset !== undefined) {
      this.devicePresetValue = tabOptions.initialDevicePreset;
    }
    if (tabOptions.initialViewportMode !== undefined) {
      this.viewportModeValue = tabOptions.initialViewportMode;
      if (tabOptions.initialViewportMode === "fixed") {
        this.viewportOwner = "agent";
      }
    }
    this.control = new SidebarBrowserTabControlState({
      tabKey: key,
      ...(tabOptions.collabTab === undefined ? {} : { collabTab: tabOptions.collabTab }),
      ...(tabOptions.createdByAgent === undefined
        ? {}
        : { createdByAgent: tabOptions.createdByAgent }),
      ...(tabOptions.boundThreadId === undefined
        ? {}
        : { boundThreadId: tabOptions.boundThreadId }),
      ...(tabOptions.boundAgentLabel === undefined
        ? {}
        : { boundAgentLabel: tabOptions.boundAgentLabel }),
      ...(tabOptions.originHostId === undefined ? {} : { originHostId: tabOptions.originHostId }),
      ...(tabOptions.thinkingHoldMs === undefined
        ? {}
        : { thinkingHoldMs: tabOptions.thinkingHoldMs }),
      now: this.nowFn,
      onBroadcast: (state) => {
        for (const viewer of this.viewers) this.send(viewer, state);
        if (state.mode === "idle") this.idleLifecycle.schedule();
        else void this.idleLifecycle.resume();
      },
      onCollabChange: () => this.tabOptions.onCollabChange?.(),
      onActionSeq: (seq) => this.diagnosticsLog?.setActionSeq(seq),
      onReleaseHeldInput: () => this.releaseAgentHeldInput(),
    });
    this.artifactsDir =
      tabOptions.artifactsDirectory ??
      resolveTabArtifactsDirectory(join(tmpdir(), "codexhost-browser-artifacts"), key);
    if (tabOptions.initialForwardMapping !== undefined) {
      this.control.inheritUrlForwardMapping(tabOptions.initialForwardMapping);
    }
    this.pictureQuality = new SidebarBrowserQualitySelection(quality.format);
    this.editables = new SidebarBrowserEditables(
      () => {
        const { page, casting, viewport } = this;
        return !this.closed && page !== undefined && this.hasVisibleViewer()
          ? { page, ready: casting?.viewport === viewport }
          : undefined;
      },
      (message) => {
        for (const viewer of this.viewers) if (viewer.visible) this.send(viewer, message);
      },
      () => {
        const { cdp, casting, viewport } = this;
        if (cdp !== undefined && casting?.viewport === viewport) void this.snapshot(cdp, casting);
      },
      (2 * 1000) / quality.maxFps,
    );
  }

  get hasPage(): boolean {
    return this.page !== undefined || this.opening !== undefined;
  }

  get pageInstanceId(): string | undefined {
    return this.pageInstanceIdValue;
  }

  get currentPage(): Page | undefined {
    return this.page;
  }

  get diagnostics(): BrowserDiagnosticsLog | undefined {
    return this.diagnosticsLog;
  }

  get dialogManager(): SidebarBrowserDialogManager | undefined {
    return this.dialogManagerValue;
  }

  get pendingDialog(): SidebarBrowserPendingDialog | undefined {
    return this.dialogManagerValue?.pendingDialog;
  }

  get artifactsDirectory(): string {
    return this.artifactsDir;
  }

  get lastSnapshot(): SnapshotMemory | undefined {
    return this.lastSnapshotValue;
  }

  set lastSnapshot(value: SnapshotMemory | undefined) {
    this.lastSnapshotValue = value;
  }

  get controlMode(): SidebarBrowserControlMode {
    return this.control.controlMode;
  }

  get controlEpoch(): number {
    return this.control.controlEpoch;
  }

  get actionSeq(): number {
    return this.control.actionSeq;
  }

  get needsFreshSnapshot(): boolean {
    return this.control.needsFreshSnapshot;
  }

  get devicePreset(): SidebarBrowserDevicePreset {
    return this.devicePresetValue;
  }

  get viewportMode(): SidebarBrowserViewportMode {
    return this.viewportModeValue;
  }

  get isCollabTab(): boolean {
    return this.control.isCollabTab;
  }

  get viewerCount(): number {
    return this.viewers.size;
  }

  get collabMeta(): CollabTabMetadata {
    return this.control.metadata(this.pageInstanceIdValue);
  }

  currentViewport(): Viewport {
    return { ...this.viewport };
  }

  currentTitle(): string {
    return this.state.title;
  }

  currentDisplayUrl(): string | undefined {
    return this.control.displayUrl(this.state.url);
  }

  isProtected(now = this.nowFn()): boolean {
    return this.control.isProtected(now);
  }

  touchLease(now = this.nowFn()): void {
    this.control.touchLease(now);
  }

  bindCollab(info: { threadId?: string; agentLabel?: string; originHostId?: string }): void {
    this.control.bindCollab(info);
  }

  get urlForwardMapping(): UrlForwardMapping | undefined {
    return this.control.urlForwardMapping;
  }

  setUrlMapping(mapping: { actualUrl: string; displayUrl: string; forwardRemote: boolean }): void {
    this.control.setUrlMapping(mapping);
  }

  toDisplayUrl(rawUrl: string): string {
    return this.control.toDisplayUrl(rawUrl);
  }

  markFreshSnapshotCaptured(): void {
    this.control.markFreshSnapshotCaptured();
  }

  summary(): SidebarBrowserCollabTabSummary {
    return this.control.summary(this.pageInstanceIdValue, this.state.url, this.state.title);
  }

  currentControlState(): SidebarBrowserControlState {
    return this.control.currentState(this.state.url);
  }

  /** Ensure a real Playwright page is open and return it with its immutable `pageInstanceId`. */
  async ensurePage(): Promise<{ page: Page; pageInstanceId: string }> {
    const page = await this.open();
    if (this.idleLifecycle.isFrozen) await this.idleLifecycle.resume();
    else this.idleLifecycle.cancel();
    if (this.pageInstanceIdValue === undefined || this.page !== page || page.isClosed()) {
      throw new Error("The browser tab was closed.");
    }
    return { page, pageInstanceId: this.pageInstanceIdValue };
  }

  /** Adopt an already-created Playwright popup page into this tab without closing it. */
  async adoptPage(page: Page): Promise<{ page: Page; pageInstanceId: string }> {
    const adopted = await (this.opening ??= (async () => {
      await this.attachPage(page);
      if (page.url() === "about:blank" && !page.isClosed()) {
        await page
          .waitForURL((url) => url.href !== "about:blank", {
            waitUntil: "commit",
            timeout: 2_000,
          })
          .catch(() => undefined);
      }
      if (!page.isClosed()) {
        await page.waitForLoadState("domcontentloaded", { timeout: 2_000 }).catch(() => undefined);
        await this.observe();
        this.editables.refresh();
        this.tabOptions.onCollabChange?.();
      }
      return page;
    })().finally(() => {
      this.opening = undefined;
    }));
    if (this.pageInstanceIdValue === undefined || this.page !== adopted || adopted.isClosed()) {
      throw new Error("The adopted browser page was closed.");
    }
    return { page: adopted, pageInstanceId: this.pageInstanceIdValue };
  }

  /** Capture a PNG screenshot through this tab's own CDP session after frame stabilization. */
  async captureScreenshot(options: {
    readonly fullPage?: boolean | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<Buffer> {
    const page = this.page;
    if (page === undefined || page.isClosed()) {
      throw new Error("The browser tab was closed.");
    }
    if (this.idleLifecycle.isFrozen) await this.idleLifecycle.resume();
    else this.idleLifecycle.cancel();
    await this.waitForStableFrame(options.signal);
    return await captureTabScreenshotViaCdp({
      cdp: this.cdp,
      page,
      fullPage: options.fullPage === true,
      signal: options.signal,
      onFallbackReemulate: () => this.emulate(),
    });
  }

  /** Strict instance-bound page lookup; never falls back to another page. */
  getBoundPage(expectedPageInstanceId?: string): Page | undefined {
    const page = this.page;
    if (page === undefined || page.isClosed()) return undefined;
    if (
      expectedPageInstanceId !== undefined &&
      this.pageInstanceIdValue !== expectedPageInstanceId
    ) {
      return undefined;
    }
    return page;
  }

  /** Sync state after an Agent navigation or page mutation. */
  async refreshState(): Promise<void> {
    if (this.idleLifecycle.isFrozen) await this.idleLifecycle.resume();
    else this.idleLifecycle.cancel();
    await this.observe();
  }

  /** Configure viewport, viewport mode (`auto` / `fixed`), and device preset for Agent-driven runs. */
  async applyAgentViewport(options: {
    viewport?: Viewport;
    device?: SidebarBrowserDevicePreset;
    viewportMode?: SidebarBrowserViewportMode;
  }): Promise<void> {
    const previousDevice = this.devicePresetValue;
    let nextViewport = this.viewport;

    if (options.device === "phone") {
      this.devicePresetValue = "phone";
      this.viewportModeValue = "fixed";
      this.viewportOwner = "agent";
      nextViewport = options.viewport ?? PHONE_DEVICE_VIEWPORT;
    } else if (options.viewportMode === "auto") {
      this.devicePresetValue = "desktop";
      this.viewportModeValue = "auto";
      this.viewportOwner = "viewer";
      const viewerVp = this.primaryViewer?.viewport ?? this.pickPrimaryViewer()?.viewport;
      nextViewport = viewerVp
        ? this.resolveViewerViewport(viewerVp)
        : DEFAULT_COLLAB_DESKTOP_VIEWPORT;
    } else if (options.viewport !== undefined) {
      if (options.device === "desktop") this.devicePresetValue = "desktop";
      this.viewportModeValue = "fixed";
      this.viewportOwner = "agent";
      nextViewport = options.viewport;
    } else if (options.device === "desktop") {
      this.devicePresetValue = "desktop";
      if (options.viewportMode === "fixed") {
        this.viewportModeValue = "fixed";
        this.viewportOwner = "agent";
      } else {
        this.viewportModeValue = "auto";
        this.viewportOwner = "viewer";
        const viewerVp = this.primaryViewer?.viewport ?? this.pickPrimaryViewer()?.viewport;
        nextViewport = viewerVp
          ? this.resolveViewerViewport(viewerVp)
          : DEFAULT_COLLAB_DESKTOP_VIEWPORT;
      }
    } else if (options.viewportMode === "fixed") {
      this.viewportModeValue = "fixed";
      this.viewportOwner = "agent";
    } else if (
      this.isCollabTab &&
      this.viewportModeValue === "auto" &&
      this.devicePresetValue === "desktop"
    ) {
      const viewerVp = this.primaryViewer?.viewport ?? this.pickPrimaryViewer()?.viewport;
      if (viewerVp) {
        nextViewport = this.resolveViewerViewport(viewerVp);
      }
    }

    const width = Math.round(nextViewport.width);
    const height = Math.round(nextViewport.height);
    const sizeChanged = width !== this.viewport.width || height !== this.viewport.height;
    const deviceChanged = previousDevice !== this.devicePresetValue || options.device !== undefined;
    this.viewport = { width, height };
    if (sizeChanged || deviceChanged) {
      this.needsFrameStabilization = true;
      this.resetPictureQuality();
      this.editables.invalidate();
      await this.emulate();
      this.adapt();
      await this.updateCasting(true);
    }
  }

  /** Wait at least two animation frames after layout/viewport changes before capturing screenshots. */
  waitForStableFrame(signal?: AbortSignal): Promise<void> {
    return waitForStableBrowserFrame({
      page: this.page,
      hasPendingDialog: this.dialogManagerValue?.hasPendingDialog === true,
      needsFrameStabilization: this.needsFrameStabilization,
      clearFrameStabilization: () => {
        this.needsFrameStabilization = false;
      },
      signal,
    });
  }

  beginAgentRun(params: {
    threadId: string;
    agentLabel: string;
    externalSignal?: AbortSignal;
  }): Promise<AgentRunSession> {
    void this.idleLifecycle.resume();
    return this.control.beginAgentRun(params, () => this.state.url);
  }

  takeover(reason: SidebarBrowserTakeoverReason): SidebarBrowserControlState {
    void this.idleLifecycle.resume();
    void this.dialogManagerValue?.clear("user_takeover");
    return this.control.takeover(reason, this.state.url);
  }

  handback(): SidebarBrowserControlState {
    return this.control.handback(this.state.url);
  }

  settleThinkingHold(threadId: string): boolean {
    return this.control.settleThinkingHold(threadId, this.state.url);
  }

  handbackOnTurnStart(threadId: string): boolean {
    return this.control.handbackOnTurnStart(threadId, this.state.url);
  }

  private releaseAgentHeldInput(): void {
    const page = this.page;
    if (
      page === undefined ||
      page.isClosed() ||
      (this.agentHeldKeys.size === 0 && this.agentHeldButtons.size === 0)
    ) {
      return;
    }
    const keys = [...this.agentHeldKeys];
    const buttons = [...this.agentHeldButtons];
    this.agentHeldKeys.clear();
    this.agentHeldButtons.clear();
    void (async () => {
      for (const key of keys) await page.keyboard.up(key).catch(() => undefined);
      for (const button of buttons) await page.mouse.up({ button }).catch(() => undefined);
    })();
  }

  owns(page: Page): boolean {
    return this.page === page;
  }

  attach(socket: WebSocket, findDirect: Viewer["findDirect"] = () => undefined): void {
    const viewer: Viewer = {
      socket,
      findDirect,
      binding: 0,
      heldKeys: new Set(),
      heldButtons: new Set(),
      visible: false,
      inFlight: [],
      delivery: new SidebarBrowserDelivery(),
      pending: undefined,
    };
    this.viewers.add(viewer);
    this.detachedAt = undefined;
    socket.on("message", (data, binary) => {
      if (binary) return;
      let parsed: SidebarBrowserClientMessage | undefined;
      try {
        parsed = parseSidebarBrowserClientMessage(JSON.parse(String(data)));
      } catch {
        return;
      }
      if (parsed !== undefined) this.receive(viewer, parsed);
    });
    socket.on("close", () => {
      this.viewers.delete(viewer);
      const primaryClosed = this.primaryViewer === viewer;
      if (primaryClosed) {
        this.primaryViewer = this.pickPrimaryViewer();
      }
      viewer.direct?.dispose();
      this.releaseInput(viewer);
      if (this.viewers.size === 0) this.detachedAt = this.nowFn();
      if (
        primaryClosed &&
        this.primaryViewer?.viewport !== undefined &&
        this.viewportOwner !== "agent" &&
        this.viewportModeValue !== "fixed"
      ) {
        void this.resize(this.resolveViewerViewport(this.primaryViewer.viewport));
      } else {
        this.adapt();
        void this.updateCasting();
      }
    });
    this.send(viewer, this.state);
    this.send(viewer, this.currentControlState());
  }

  /** The page opened a window; viewers open its address as another tab. */
  openRequested(url: string): void {
    for (const viewer of this.viewers) this.send(viewer, { type: "open", url });
  }

  /** Report a failure that prevents the page from existing, such as a missing browser. */
  fail(error: string): void {
    this.publish({ ...this.state, loading: false, error });
  }

  async close(): Promise<void> {
    this.closed = true;
    this.idleLifecycle.reset();
    clearInterval(this.titlePoll);
    this.editables.pause();
    this.resetPictureQuality();
    this.control.abortAll(new Error("The browser tab was closed."));
    for (const viewer of this.viewers) viewer.socket.close(1001, "closed");
    this.viewers.clear();
    this.primaryViewer = undefined;
    this.diagnosticsLog?.dispose();
    this.diagnosticsLog = undefined;
    const dialogManager = this.dialogManagerValue;
    this.dialogManagerValue = undefined;
    await dialogManager?.dispose("tab_closed");
    const page = this.page ?? (await this.opening?.catch(() => undefined));
    this.page = undefined;
    this.pageInstanceIdValue = undefined;
    this.lastSnapshotValue = undefined;
    await page?.close().catch(() => undefined);
  }

  private isDrivingForTakeover(): boolean {
    return this.control.isDrivingForTakeover;
  }

  private receive(viewer: Viewer, message: SidebarBrowserClientMessage): void {
    switch (message.type) {
      case "ack":
        this.acknowledged(viewer, message.sequence);
        return;
      case "transport":
        this.changeTransport(viewer, message.binding, message.peer);
        return;
      case "control":
        if (message.action === "takeover") {
          this.primaryViewer = viewer;
          this.takeover("manual_button");
        } else if (message.action === "handback") {
          this.handback();
        }
        return;
      case "visible":
        if (viewer.visible === message.visible) return;
        viewer.visible = message.visible;
        if (viewer.visible) this.send(viewer, this.editables.current);
        else {
          viewer.pending = undefined;
          viewer.delivery = new SidebarBrowserDelivery();
        }
        this.adapt();
        void this.updateCasting(viewer.visible);
        return;
      case "viewport":
        this.inputBatcher.seal();
        void this.resizeFromViewer(viewer, message);
        return;
      case "navigate":
        this.primaryViewer = viewer;
        this.touchLease();
        if (this.isDrivingForTakeover()) this.takeover("navigation");
        this.inputBatcher.seal();
        void this.navigate(message.url);
        return;
      case "back":
      case "forward":
      case "reload":
        this.primaryViewer = viewer;
        this.touchLease();
        if (this.isDrivingForTakeover()) this.takeover("navigation");
        this.inputBatcher.seal();
        void this.history(message.type);
        return;
      default: {
        // Explicit human interaction while an Agent drives triggers synchronous zero-extra-click takeover.
        // Mouse hover/move with no button held is intentionally ignored so passing over the sidebar never interrupts.
        const isTakeoverPointer =
          (message.type === "mouse" && message.action === "down") || message.type === "wheel";
        const isTakeoverKeyboard =
          (message.type === "key" && message.action === "down") || message.type === "text";
        if (isTakeoverPointer || isTakeoverKeyboard) {
          this.primaryViewer = viewer;
          this.touchLease();
          if (this.isDrivingForTakeover()) {
            this.takeover(isTakeoverPointer ? "pointer_input" : "keyboard_input");
          }
        }
        this.dispatchInput(viewer, message);
      }
    }
  }

  private acknowledged(viewer: Viewer, sequence: number): void {
    const index = viewer.inFlight.findIndex((frame) => frame.sequence === sequence);
    if (index < 0) return;
    const via = viewer.direct ? "direct" : "socket";
    const bytes = inFlightBytes(viewer, via);
    const spareSlot = bytes === inFlightBytes(viewer) && hasSpareSlot(viewer, bytes);
    const acknowledged = viewer.inFlight.splice(0, index + 1);
    const delivered = acknowledged.reduce(
      (sum, frame) => sum + (frame.via === via ? frame.bytes : 0),
      0,
    );
    if (delivered > 0)
      viewer.delivery.acknowledged(
        performance.now(),
        delivered,
        viewer.inFlight.some((frame) => frame.via === via),
        spareSlot,
      );
    viewer.direct?.acknowledged(sequence);
    this.adapt();
    this.flush(viewer);
  }

  private changeTransport(viewer: Viewer, id: number, peer: string | undefined): void {
    if (peer === undefined) {
      if (id === viewer.binding) this.fallback(viewer, id, "client-request");
      return;
    }
    if (id <= viewer.binding) return;
    viewer.binding = id;
    const session = viewer.findDirect(peer);
    const binding = session?.bind(this.key, (reason) => this.fallback(viewer, id, reason));
    if (!session || !binding) {
      this.fallback(viewer, id, "client-request");
      return;
    }
    const direct = new SidebarDirectFrames(
      binding,
      () => this.flush(viewer),
      (sequence) => this.acknowledged(viewer, sequence),
      (bytes) => this.recordFrameBytes(viewer, "direct", bytes),
    );
    if (!direct.usable) {
      direct.dispose();
      this.fallback(viewer, id, "message-size");
      return;
    }
    this.clearDirect(viewer);
    viewer.direct = direct;
    viewer.session = session;
    viewer.delivery = new SidebarBrowserDelivery();
    this.send(viewer, {
      type: "transport",
      binding: id,
      via: "direct",
      from: viewer.pending?.sequence ?? this.sequence + 1,
    });
    this.adapt();
    this.flush(viewer);
  }

  private clearDirect(viewer: Viewer): boolean {
    const direct = viewer.direct;
    if (!direct) return false;
    delete viewer.direct;
    direct.dispose();
    for (let i = viewer.inFlight.length - 1; i >= 0; i--)
      if (viewer.inFlight[i]?.via === "direct") viewer.inFlight.splice(i, 1);
    viewer.delivery = new SidebarBrowserDelivery();
    return true;
  }

  private fallback(viewer: Viewer, id: number, reason: string): void {
    if (id !== viewer.binding) return;
    if (this.clearDirect(viewer)) {
      viewer.session?.fallback(reason);
      if (reason === "revoked" || reason === "shutdown") return;
      const latest = this.latest;
      if (
        viewer.visible &&
        latest?.cast === this.casting &&
        latest &&
        !viewer.inFlight.some((frame) => frame.sequence === latest.picture.sequence)
      )
        viewer.pending = latest.picture;
    }
    this.send(viewer, { type: "transport", binding: id, via: "socket" });
    this.flush(viewer);
    this.adapt();
  }

  private async navigate(url: string): Promise<void> {
    if (!/^https?:\/\//iu.test(url)) {
      this.fail("Only HTTP and HTTPS addresses can be opened.");
      return;
    }
    this.publish({ ...this.state, url: this.state.url ?? url, loading: true, error: undefined });
    let page: Page;
    try {
      page = await this.open();
      if (this.idleLifecycle.isFrozen) await this.idleLifecycle.resume();
      else this.idleLifecycle.cancel();
    } catch (error) {
      this.fail(message(error));
      return;
    }
    this.editables.invalidate();
    await this.dialogManagerValue?.clear("navigation");
    await page
      .goto(url, { waitUntil: "commit", timeout: NAVIGATION_TIMEOUT_MS })
      .catch(async (error: unknown) => {
        if (this.dialogManagerValue?.hasPendingDialog || page.isClosed() || this.page !== page) {
          await this.dialogManagerValue?.clear("navigation_error");
        }
        if (this.page === page)
          this.publish({ ...this.state, loading: false, error: message(error) });
      });
    await this.observe();
  }

  private async history(command: "back" | "forward" | "reload"): Promise<void> {
    const page = this.page;
    if (page === undefined) {
      if (command === "reload" && this.state.url !== undefined) await this.navigate(this.state.url);
      return;
    }
    if (this.idleLifecycle.isFrozen) await this.idleLifecycle.resume();
    else this.idleLifecycle.cancel();
    this.publish({ ...this.state, error: undefined });
    this.editables.invalidate();
    await this.dialogManagerValue?.clear("navigation");
    const options = { waitUntil: "commit" as const, timeout: NAVIGATION_TIMEOUT_MS };
    await (
      command === "back"
        ? page.goBack(options)
        : command === "forward"
          ? page.goForward(options)
          : page.reload(options)
    ).catch(async (error: unknown) => {
      if (this.dialogManagerValue?.hasPendingDialog || page.isClosed() || this.page !== page) {
        await this.dialogManagerValue?.clear("navigation_error");
      }
      if (this.page === page)
        this.publish({ ...this.state, loading: false, error: message(error) });
    });
    await this.observe();
  }

  private open(): Promise<Page> {
    if (this.page !== undefined) return Promise.resolve(this.page);
    this.opening ??= (async () => {
      const page = await (await this.context()).newPage();
      return await this.attachPage(page);
    })().finally(() => {
      this.opening = undefined;
    });
    return this.opening;
  }

  private async attachPage(page: Page): Promise<Page> {
    if (this.closed || (typeof page.isClosed === "function" && page.isClosed())) {
      await page.close().catch(() => undefined);
      throw new Error("The browser tab was closed.");
    }
    // Attach diagnostics and native dialog management immediately after Page creation.
    this.diagnosticsLog?.dispose();
    const diagnosticsLog = new BrowserDiagnosticsLog(page, {
      artifactsDirectory: this.artifactsDir,
      rewriteUrl: (rawUrl) => this.toDisplayUrl(rawUrl),
    });
    this.diagnosticsLog = diagnosticsLog;
    void this.dialogManagerValue?.dispose("page_replaced");
    const dialogManager = new SidebarBrowserDialogManager(page, { now: this.nowFn });
    this.dialogManagerValue = dialogManager;
    this.pageInstanceIdValue = randomUUID();
    this.lastSnapshotValue = undefined;

    let cdp: CDPSession | undefined;
    const detach: Array<() => void> = [];
    const reset = (reason: string) => {
      if (this.diagnosticsLog === diagnosticsLog) {
        diagnosticsLog.dispose();
        this.diagnosticsLog = undefined;
      }
      if (this.dialogManagerValue === dialogManager) {
        this.dialogManagerValue = undefined;
        void dialogManager.dispose(reason);
      }
      if (this.page === page) this.page = undefined;
      if (cdp !== undefined && this.cdp === cdp) this.cdp = undefined;
      if (this.page === undefined) {
        this.idleLifecycle.reset();
        this.pageInstanceIdValue = undefined;
        this.lastSnapshotValue = undefined;
        this.mainFrame = undefined;
        this.casting = undefined;
        clearInterval(this.titlePoll);
        this.titlePoll = undefined;
      }
    };

    try {
      cdp = await page.context().newCDPSession(page);
      const activeCdp = cdp;
      this.page = page;
      this.cdp = activeCdp;
      const bindCdp = (event: string, listener: (...args: never[]) => void) => {
        activeCdp.on(event as never, listener);
        detach.push(() => activeCdp.off(event as never, listener));
      };
      const bindPage = (event: string, listener: (...args: never[]) => void) => {
        page.on(event as never, listener as never);
        detach.push(() => page.off(event as never, listener as never));
      };
      bindCdp("Page.screencastFrame", (frame: ScreencastFrame) => {
        this.screencastFrame(activeCdp, frame);
      });
      bindCdp("Page.frameStartedLoading", ({ frameId }: { frameId: string }) => {
        if (this.page === page && frameId === this.mainFrame)
          this.publish({ ...this.state, loading: true, error: undefined });
      });
      bindCdp("Page.frameStoppedLoading", ({ frameId }: { frameId: string }) => {
        if (this.page !== page || frameId !== this.mainFrame) return;
        this.publish({ ...this.state, loading: false });
        void this.observe();
      });
      bindPage("framenavigated", (frame: ReturnType<Page["mainFrame"]>) => {
        this.editables.invalidate();
        if (frame === page.mainFrame()) {
          if (this.dialogManagerValue?.hasPendingDialog) {
            void this.dialogManagerValue.clear("navigation_committed");
          }
          this.resetPictureQuality();
          void this.updateCasting();
          void this.observe();
        }
      });
      bindPage("frameattached", () => this.editables.invalidate());
      bindPage("framedetached", () => this.editables.invalidate());
      bindPage("load", () => {
        this.editables.refresh();
        void this.observe();
      });
      bindPage("close", () => {
        if (this.page !== page) return;
        reset("page_closed");
        this.resetPictureQuality();
        this.control.abortAll(new Error("The page was closed."));
        this.publish({ ...this.state, loading: false, error: "The page was closed." });
        this.tabOptions.onCollabChange?.();
      });
      bindPage("crash", () => {
        if (this.page === page) void this.dialogManagerValue?.clear("page_crashed");
        this.publish({ ...this.state, loading: false, error: "The page crashed; reload it." });
      });
      // Untrusted page content can only request a refresh; it never supplies the hit areas.
      await page.exposeBinding(EDITABLE_CHANGE_BINDING, () => {
        if (this.page === page) this.editables.refresh();
      });
      await activeCdp.send("Page.enable");
      this.mainFrame = (await activeCdp.send("Page.getFrameTree")).frameTree.frame.id;
      await this.emulate();
      await this.updateCasting(true);
      return page;
    } catch (error) {
      for (const off of detach) off();
      reset("attach_failed");
      throw error;
    }
  }

  private async observe(): Promise<void> {
    const page = this.page;
    const cdp = this.cdp;
    if (page === undefined || cdp === undefined || this.dialogManagerValue?.hasPendingDialog) {
      return;
    }
    try {
      const url = page.url();
      const history = await cdp.send("Page.getNavigationHistory");
      const title = await page.title().catch(() => this.state.title);
      if (this.page !== page) return;
      const failed = url.startsWith("chrome-error:");
      const displayUrl = failed ? this.state.url : this.toDisplayUrl(url);
      if (!failed && url !== "about:blank") {
        this.control.recordObservedUrl(url, displayUrl);
      }
      // The blank document every new page starts with is not a place to go back to.
      const first = history.entries.findIndex((entry) => entry.url !== "about:blank");
      this.publish({
        ...this.state,
        url: displayUrl,
        title,
        loading: this.state.loading && !failed,
        canGoBack: first >= 0 && history.currentIndex > first,
        canGoForward: history.currentIndex < history.entries.length - 1,
      });
    } catch {
      // Navigation replaced the document while reading; the next event observes it.
    }
  }

  private pickPrimaryViewer(): Viewer | undefined {
    let fallback: Viewer | undefined;
    for (const candidate of this.viewers) {
      if ((candidate.viewport?.width ?? 0) >= DESKTOP_VIEWPORT_MIN_WIDTH) return candidate;
      fallback ??= candidate;
    }
    return fallback;
  }

  private resolveViewerViewport(viewerViewport: Viewport): Viewport {
    if (
      this.isCollabTab &&
      this.viewportModeValue === "auto" &&
      this.devicePresetValue === "desktop"
    ) {
      return computeCollabAutoViewport(viewerViewport);
    }
    return viewerViewport;
  }

  private async resizeFromViewer(viewer: Viewer, viewport: Viewport): Promise<void> {
    const rounded = { width: Math.round(viewport.width), height: Math.round(viewport.height) };
    viewer.viewport = rounded;
    const shouldPromotePrimary =
      this.primaryViewer === undefined ||
      this.primaryViewer === viewer ||
      ((this.primaryViewer.viewport?.width ?? 0) < DESKTOP_VIEWPORT_MIN_WIDTH &&
        rounded.width >= DESKTOP_VIEWPORT_MIN_WIDTH);
    if (shouldPromotePrimary) {
      this.primaryViewer = viewer;
    }
    if (this.viewportOwner === "agent" || this.viewportModeValue === "fixed") return;
    if (shouldPromotePrimary) {
      await this.resize(this.resolveViewerViewport(rounded));
    }
  }

  private async resize(viewport: Viewport): Promise<void> {
    const width = Math.round(viewport.width);
    const height = Math.round(viewport.height);
    if (width === this.viewport.width && height === this.viewport.height) return;
    this.viewport = { width, height };
    this.needsFrameStabilization = true;
    this.resetPictureQuality();
    this.editables.invalidate();
    await this.emulate();
    this.adapt();
    await this.updateCasting(true);
  }

  private async emulate(): Promise<void> {
    const cdp = this.cdp;
    if (cdp === undefined) return;
    const { width, height } = this.viewport;
    if (this.devicePresetValue === "phone") {
      this.touchEmulationActive = true;
      await cdp
        .send("Emulation.setDeviceMetricsOverride", {
          width,
          height,
          // Keep 0 so screencast frames, Playwright hit-testing, and boundingBox share the host scale.
          deviceScaleFactor: 0,
          mobile: true,
          screenWidth: width,
          screenHeight: height,
        })
        .catch(() => undefined);
      await cdp
        .send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 })
        .catch(() => undefined);
      await cdp
        .send("Emulation.setUserAgentOverride", {
          userAgent: PHONE_DEVICE_USER_AGENT,
          platform: "iPhone",
        })
        .catch(() => undefined);
      return;
    }
    await cdp
      .send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        // 0 keeps the browser's real scale, which screencast frames are rendered at.
        deviceScaleFactor: 0,
        mobile: false,
        screenWidth: width,
        screenHeight: height,
      })
      .catch(() => undefined);
    if (this.touchEmulationActive) {
      this.touchEmulationActive = false;
      await cdp
        .send("Emulation.setTouchEmulationEnabled", { enabled: false })
        .catch(() => undefined);
      const desktopUa = this.tabOptions.getDefaultUserAgent?.();
      if (desktopUa) {
        await cdp
          .send("Emulation.setUserAgentOverride", { userAgent: desktopUa })
          .catch(() => undefined);
      }
    }
  }

  private adapt(now = performance.now()): void {
    const rates = [...this.viewers]
      .filter((viewer) => viewer.visible)
      .map((viewer) => {
        const bytes = inFlightBytes(viewer, viewer.direct ? "direct" : "socket");
        return viewer.delivery.rate(
          now,
          bytes,
          bytes === inFlightBytes(viewer) && hasSpareSlot(viewer, bytes),
        );
      });
    const previous = this.pictureQuality.mode;
    const mode = this.pictureQuality.update(now, rates);
    const deadline = this.pictureQuality.deadline;
    if (
      deadline === undefined ||
      this.qualityCheckAt === undefined ||
      deadline < this.qualityCheckAt
    ) {
      clearTimeout(this.qualityTimer);
      this.qualityCheckAt = deadline;
      if (deadline !== undefined)
        this.qualityTimer = setTimeout(
          () => {
            this.qualityCheckAt = undefined;
            this.adapt();
          },
          Math.max(1, Math.ceil(deadline - now)),
        );
    }
    if (previous !== mode) void this.updateCasting();
  }

  private resetPictureQuality(): void {
    clearTimeout(this.qualityTimer);
    this.qualityCheckAt = undefined;
    this.pictureQuality = new SidebarBrowserQualitySelection(this.quality.format);
  }

  private updateCasting(freshPicture = false): Promise<void> {
    this.freshPicture ||= freshPicture;
    this.castUpdates = this.castUpdates.then(() => this.applyCasting());
    return this.castUpdates;
  }

  private async applyCasting(): Promise<void> {
    const { cdp, page, casting, viewport, freshPicture } = this;
    const { mode } = this.pictureQuality;
    this.freshPicture = false;
    if (cdp === undefined || this.closed) return;
    if (!this.hasVisibleViewer()) {
      clearInterval(this.titlePoll);
      this.titlePoll = undefined;
      this.editables.pause();
      this.casting = undefined;
      this.resetPictureQuality();
      await casting?.stop(cdp);
      this.idleLifecycle.schedule();
      return;
    }
    if (this.idleLifecycle.isFrozen) {
      await this.idleLifecycle.resume();
      if (this.cdp !== cdp || this.closed || !this.hasVisibleViewer()) return;
    } else {
      this.idleLifecycle.cancel();
    }
    this.titlePoll ??= setInterval(() => {
      void this.observe();
    }, TITLE_POLL_MS);
    if (casting?.viewport === viewport && casting.mode === mode) {
      if (freshPicture) void this.snapshot(cdp, casting);
      return;
    }
    this.casting = undefined;
    for (const viewer of this.viewers) viewer.pending = undefined;
    await casting?.stop(cdp);
    const current = () =>
      this.cdp === cdp &&
      !this.closed &&
      this.hasVisibleViewer() &&
      this.viewport === viewport &&
      this.pictureQuality.mode === mode;
    if (!current()) return;
    // Chrome can finish a stopped encode after restart. Isolate temporary quality levels so
    // late JPEG or 1x events (and their ACKs) cannot leak into the full-resolution PNG cast.
    const castCdp =
      mode === "full"
        ? cdp
        : await page
            ?.context()
            .newCDPSession(page)
            .catch(() => undefined);
    if (!current()) {
      if (castCdp && castCdp !== cdp) await castCdp.detach().catch(() => undefined);
      return;
    }
    if (!castCdp) {
      this.resetPictureQuality();
      void this.updateCasting(true);
      return;
    }
    if (castCdp !== cdp)
      castCdp.on("Page.screencastFrame", (frame: ScreencastFrame) =>
        this.screencastFrame(castCdp, frame),
      );
    const next = new SidebarBrowserCast(castCdp, viewport, mode, this.quality);
    this.casting = next;
    if (casting === undefined) this.editables.refresh();
    else this.editables.resume();
    const started = await next.start();
    if (!current()) return;
    if (mode !== "full" && !started) {
      this.resetPictureQuality();
      void this.updateCasting(true);
      return;
    }
    // A static page may not repaint after a restart, in particular when leaving JPEG.
    if (mode !== "motion") void this.snapshot(cdp, next);
  }

  private screencastFrame(cdp: CDPSession, frame: ScreencastFrame): void {
    const cast = this.casting;
    if (cast?.cdp !== cdp) return;
    const now = performance.now();
    let changed = true;
    if (this.currentCast(cast)) {
      const image = Buffer.from(frame.data, "base64");
      const sample = cast.sample(frame.data, image.length, now, () => {
        for (const viewer of this.viewers)
          if (viewer.visible && viewer.pending !== undefined) return true;
        return false;
      });
      this.pictureQuality.picture(sample);
      changed = sample.changed;
      // Do not re-deliver an identical picture, while still delivering a newer frame whose
      // earlier arrival was rate-limited by allowPicture().
      if (cast.needsDelivery(frame.data) && cast.allowPicture(now)) {
        cast.markDelivered(frame.data);
        this.deliver(image, cast);
      }
      if (sample.changed || cast.mode === "motion") this.adapt(now);
    }
    cast.acknowledge(frame.sessionId, now, () => this.casting === cast, changed);
  }

  private async snapshot(cdp: CDPSession, casting: SidebarBrowserCast): Promise<void> {
    const sequence = this.sequence;
    const generation = this.editables.current.generation;
    try {
      const shot = await casting.snapshot(cdp);
      if (
        this.currentCast(casting) &&
        this.sequence === sequence &&
        casting.allowPicture(performance.now())
      ) {
        const image = Buffer.from(shot.data, "base64");
        this.pictureQuality.size(image.length);
        this.deliver(image, casting, generation);
      }
    } catch {
      // The page is navigating or gone; the next screencast frame replaces this one.
    }
  }

  private currentCast(cast: SidebarBrowserCast): boolean {
    return (
      !this.closed &&
      this.casting === cast &&
      cast.viewport === this.viewport &&
      cast.mode === this.pictureQuality.mode &&
      this.hasVisibleViewer()
    );
  }

  private hasVisibleViewer(): boolean {
    for (const viewer of this.viewers) if (viewer.visible) return true;
    return false;
  }

  private deliver(
    image: Buffer,
    cast: SidebarBrowserCast,
    generation = this.editables.current.generation,
  ): void {
    const { viewport, format } = cast;
    const sequence = ++this.sequence;
    this.editables.frame(generation);
    const frame = Buffer.concat([
      encodeSidebarBrowserFrameHeader({
        format,
        ...viewport,
        sequence,
        generation,
      }),
      image,
    ]);
    const picture = { sequence, frame };
    this.latest = { cast, picture };
    for (const viewer of this.viewers) {
      if (!viewer.visible) continue;
      viewer.pending = picture;
      this.flush(viewer);
    }
  }

  private flush(viewer: Viewer): void {
    const pending = viewer.pending;
    const bytesInFlight = inFlightBytes(viewer);
    if (
      pending === undefined ||
      this.casting === undefined ||
      !this.currentCast(this.casting) ||
      viewer.socket.readyState !== viewer.socket.OPEN ||
      viewer.inFlight.length >= MAX_IN_FLIGHT_FRAMES ||
      (bytesInFlight > 0 && bytesInFlight + pending.frame.length > MAX_IN_FLIGHT_BYTES)
    )
      return;
    const { direct, socket } = viewer;
    if (direct ? !direct.canSend(pending) : socket.bufferedAmount > MAX_IN_FLIGHT_BYTES) return;
    viewer.pending = undefined;
    viewer.inFlight.push({
      sequence: pending.sequence,
      bytes: pending.frame.length,
      via: direct ? "direct" : "socket",
    });
    viewer.delivery.sent(performance.now());
    if (direct) direct.send(pending);
    else {
      this.recordFrameBytes(viewer, "socket", pending.frame.length);
      socket.send(pending.frame, { binary: true }, (error) => {
        if (!error) this.flush(viewer);
      });
    }
  }

  private recordFrameBytes(viewer: Viewer, via: "direct" | "socket", bytes: number): void {
    this.countFrameBytes(via, bytes);
    viewer.session?.countFrameBytes(via, bytes);
  }

  private dispatchInput(viewer: Viewer, message: SidebarBrowserInput): void {
    const page = this.page;
    if (page === undefined) return;
    if (
      viewer.visible &&
      (message.type !== "mouse" || message.action !== "move" || viewer.heldButtons.size > 0)
    ) {
      const now = performance.now();
      this.pictureQuality.input(now);
      this.casting?.resetPace();
      this.adapt(now);
    }
    const take = this.inputBatcher.enqueue(viewer, page, message);
    if (take === undefined) return;
    this.input = this.input
      .then(async () => {
        const message = take();
        if (this.page !== page) return;
        switch (message.type) {
          case "mouse": {
            await page.mouse.move(message.x, message.y);
            if (message.action === "move") return;
            const button = message.button === "none" ? "left" : message.button;
            const options = { button, clickCount: Math.max(1, message.clickCount) };
            await (message.action === "down" ? page.mouse.down(options) : page.mouse.up(options));
            if (message.action === "down") viewer.heldButtons.add(button);
            else viewer.heldButtons.delete(button);
            return;
          }
          case "wheel":
            await page.mouse.move(message.x, message.y);
            await page.mouse.wheel(message.deltaX, message.deltaY);
            return;
          case "key":
            await (message.action === "down"
              ? page.keyboard.down(message.key)
              : page.keyboard.up(message.key));
            if (message.action === "down") viewer.heldKeys.add(message.key);
            else viewer.heldKeys.delete(message.key);
            return;
          case "text":
            await page.keyboard.insertText(message.text);
        }
      })
      .catch(() => undefined);
  }

  /** Release only this viewer's held input, after all its already queued events. */
  private releaseInput(viewer: Viewer): void {
    const page = this.page;
    this.inputBatcher.seal();
    this.input = this.input
      .then(async () => {
        if (page === undefined || this.page !== page) return;
        const remaining = [...this.viewers];
        for (const key of viewer.heldKeys)
          if (!remaining.some((other) => other.heldKeys.has(key)))
            await page.keyboard.up(key).catch(() => undefined);
        for (const button of viewer.heldButtons)
          if (!remaining.some((other) => other.heldButtons.has(button)))
            await page.mouse.up({ button }).catch(() => undefined);
      })
      .catch(() => undefined);
  }

  private publish(state: SidebarBrowserState): void {
    this.state = state;
    const serialized = JSON.stringify(state);
    if (serialized === this.sentState) return;
    this.sentState = serialized;
    for (const viewer of this.viewers) this.send(viewer, state);
  }

  private send(viewer: Viewer, message: SidebarBrowserServerMessage): void {
    if (viewer.socket.readyState === viewer.socket.OPEN)
      viewer.socket.send(JSON.stringify(message), (error) => {
        if (!error) this.flush(viewer);
      });
  }
}

function hasSpareSlot(viewer: Viewer, bytes: number): boolean {
  return hasViewerSpareSlot(viewer, bytes, MAX_IN_FLIGHT_BYTES);
}
