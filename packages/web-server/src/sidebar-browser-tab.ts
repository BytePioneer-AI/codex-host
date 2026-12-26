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
import type { BrowserContext, CDPSession, Download, Page } from "playwright-core";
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
  DEFAULT_COLLAB_DESKTOP_VIEWPORT,
  SidebarBrowserCast,
  applyTabDeviceEmulation,
  computeCastDimensions,
  computeCollabAutoViewport,
  computeVisibleDisplayScale,
  resolveAgentViewportUpdate,
  type SidebarBrowserQuality,
  type SidebarBrowserViewport as Viewport,
} from "./sidebar-browser-cast.ts";
import { SidebarBrowserQualitySelection } from "./sidebar-browser-quality.ts";
import { EDITABLE_CHANGE_BINDING, SidebarBrowserEditables } from "./sidebar-browser-input.ts";
import {
  SidebarBrowserInputBatcher,
  type SidebarBrowserInput,
} from "./sidebar-browser-input-batcher.ts";
import {
  applySidebarBrowserInput,
  SidebarBrowserSelectPopupManager,
} from "./sidebar-browser-select.ts";
import { SidebarBrowserElementPicker } from "./element-picker-cdp.ts";
import { SidebarDirectFrames, type SidebarDirectFrame } from "./sidebar-browser-direct-frames.ts";
import type { SidebarDirectSession } from "./sidebar-browser-direct.ts";
import {
  BrowserDiagnosticsLog,
  resolveTabArtifactsDirectory,
} from "./sidebar-browser-diagnostics.ts";
import { SidebarBrowserDialogManager } from "./sidebar-browser-dialog.ts";
import type { SidebarBrowserDownloads } from "./sidebar-browser-downloads.ts";
import type { SnapshotMemory } from "./sidebar-browser-observe.ts";
import {
  SidebarBrowserTabControlState,
  type AgentRunSession,
  type BrowserHandbackResumePayload,
  type CollabTabMetadata,
  type UrlForwardMapping,
} from "./sidebar-browser-control-state.ts";
import { captureTabScreenshotViaCdp } from "./sidebar-browser-popup.ts";
import {
  SidebarBrowserIdleLifecycle,
  formatBrowserError as message,
  hasSpareSlot as hasViewerSpareSlot,
  inFlightBytes,
  matchHeldInputRelease,
  releaseAgentHeldPageInput,
  releaseAllViewersHeldInput,
  releaseDisconnectedViewerInput,
  releaseMatchingViewerInput,
  waitForStableBrowserFrame,
} from "./sidebar-browser-lifecycle.ts";

export {
  DEFAULT_SIDEBAR_BROWSER_QUALITY,
  computeCollabAutoViewport,
  type SidebarBrowserQuality,
} from "./sidebar-browser-cast.ts";
export {
  UserTakeoverError,
  type AgentRunSession,
  type BrowserHandbackResumePayload,
  type CollabTabMetadata,
} from "./sidebar-browser-control-state.ts";

const MAX_IN_FLIGHT_FRAMES = 2;
/** Enough for two typical 2x PNGs; a larger PNG may use the window alone. */
const MAX_IN_FLIGHT_BYTES = 512 * 1024;
const NAVIGATION_TIMEOUT_MS = 30_000;
const TITLE_POLL_MS = 1000;
const DESKTOP_VIEWPORT_MIN_WIDTH = 768;

export interface SidebarBrowserTabOptions {
  readonly artifactsDirectory?: string;
  readonly downloads?: SidebarBrowserDownloads;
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
  readonly onHandbackResume?: (payload: BrowserHandbackResumePayload) => Promise<void> | void;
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
  touch: boolean;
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
  private activeLifecycleOps = 0;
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
  private readonly getFallbackUrl = () => this.state.url;
  private sentState = "";
  /** `document.title` changes raise no CDP event; titles are re-read while someone is watching. */
  private titlePoll: ReturnType<typeof setInterval> | undefined;
  private sequence = 0;
  private latest: { cast: SidebarBrowserCast; picture: SidebarDirectFrame } | undefined;
  private readonly editables: SidebarBrowserEditables;
  private readonly selectPopups: SidebarBrowserSelectPopupManager;
  private readonly elementPicker: SidebarBrowserElementPicker<Viewer>;
  private input: Promise<unknown> = Promise.resolve();
  private readonly inputBatcher = new SidebarBrowserInputBatcher<Viewer, Page>();
  private lastMousePosition: { x: number; y: number } | undefined;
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
        Boolean(this.cdp && this.page) &&
        !this.hasVisibleViewer() &&
        !this.isDrivingForTakeover() &&
        !(this.controlMode === "awaiting_user" || this.controlMode === "user_control") &&
        this.activeLifecycleOps === 0 &&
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
    } else if (tabOptions.collabTab === true) {
      this.viewportModeValue = "fixed";
      this.viewportOwner = "agent";
    }
    this.control = new SidebarBrowserTabControlState({
      tabKey: key,
      collabTab: tabOptions.collabTab,
      createdByAgent: tabOptions.createdByAgent,
      boundThreadId: tabOptions.boundThreadId,
      boundAgentLabel: tabOptions.boundAgentLabel,
      originHostId: tabOptions.originHostId,
      thinkingHoldMs: tabOptions.thinkingHoldMs,
      now: this.nowFn,
      onBroadcast: (state) => {
        this.broadcast(state);
        if (state.mode === "idle") this.idleLifecycle.schedule();
        else void this.idleLifecycle.resume();
      },
      onCollabChange: () => this.tabOptions.onCollabChange?.(),
      onActionSeq: (seq) => this.diagnosticsLog?.setActionSeq(seq),
      onReleaseHeldInput: () => this.releaseAgentHeldInput(),
      onReleaseViewerHeldInput: () => this.releaseAllViewerHeldInput(),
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
        return !this.closed && page !== undefined && this.hasTouchVisibleViewer()
          ? { page, ready: casting?.viewport === viewport }
          : undefined;
      },
      (message) => {
        for (const viewer of this.viewers)
          if (viewer.visible && viewer.touch) this.send(viewer, message);
      },
      () => {
        const { cdp, casting, viewport } = this;
        if (cdp !== undefined && casting?.viewport === viewport) void this.snapshot(cdp, casting);
      },
      (2 * 1000) / quality.maxFps,
    );
    this.selectPopups = new SidebarBrowserSelectPopupManager((popup) => {
      for (const viewer of this.viewers) {
        if (viewer.visible || popup === null) this.send(viewer, { type: "select-popup", popup });
      }
    });
    this.elementPicker = new SidebarBrowserElementPicker(
      () =>
        !this.closed && this.cdp !== undefined
          ? { cdp: this.cdp, viewport: this.viewport }
          : undefined,
      (viewer, message) => this.send(viewer, message),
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
    await this.idleLifecycle.resume();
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

  private async withLifecycleOp<T>(work: () => Promise<T>): Promise<T> {
    this.activeLifecycleOps += 1;
    try {
      await this.idleLifecycle.resume();
      return await work();
    } finally {
      this.activeLifecycleOps -= 1;
      this.idleLifecycle.schedule();
    }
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
    return await this.withLifecycleOp(async () => {
      await this.waitForStableFrame(options.signal);
      return await captureTabScreenshotViaCdp({
        cdp: this.cdp,
        page,
        fullPage: options.fullPage === true,
        signal: options.signal,
        onFallbackReemulate: () => this.emulate(),
      });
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
    await this.withLifecycleOp(() => this.observe());
  }

  /** Configure viewport, viewport mode (`auto` / `fixed`), and device preset for Agent-driven runs. */
  async applyAgentViewport(options: {
    viewport?: Viewport;
    device?: SidebarBrowserDevicePreset;
    viewportMode?: SidebarBrowserViewportMode;
  }): Promise<void> {
    const next = resolveAgentViewportUpdate(
      {
        viewport: this.viewport,
        devicePreset: this.devicePresetValue,
        viewportMode: this.viewportModeValue,
        viewportOwner: this.viewportOwner,
        isCollabTab: this.isCollabTab,
        viewerViewport: this.primaryViewer?.viewport ?? this.pickPrimaryViewer()?.viewport,
      },
      options,
    );
    this.devicePresetValue = next.devicePreset;
    this.viewportModeValue = next.viewportMode;
    this.viewportOwner = next.viewportOwner;
    this.viewport = next.viewport;
    if (next.needsUpdate) {
      this.needsFrameStabilization = true;
      this.resetPictureQuality();
      this.invalidateDocumentState();
      this.elementPicker.invalidate("resize");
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

  async beginAgentRun(params: {
    threadId: string;
    agentLabel: string;
    externalSignal?: AbortSignal;
  }): Promise<AgentRunSession> {
    this.lastMousePosition = undefined;
    this.selectPopups.clear();
    const session = await this.control.beginAgentRun(params, this.getFallbackUrl);
    await this.idleLifecycle.resume();
    return session;
  }

  requestHandoff(params: {
    readonly threadId: string;
    readonly agentLabel: string;
    readonly reason: string;
    readonly originHostId?: string;
  }): SidebarBrowserControlState {
    void this.idleLifecycle.resume();
    return this.control.requestHandoff(params, this.state.url);
  }
  takeover(reason: SidebarBrowserTakeoverReason): SidebarBrowserControlState {
    void this.idleLifecycle.resume();
    void this.dialogManagerValue?.clear("user_takeover");
    return this.control.takeover(reason, this.state.url);
  }
  handback(): SidebarBrowserControlState {
    const result = this.control.handback(this.state.url);
    if (result.resume !== undefined && this.tabOptions.onHandbackResume !== undefined) {
      void Promise.resolve(this.tabOptions.onHandbackResume(result.resume)).catch((error) => {
        console.warn("[sidebar-browser] handback resume callback failed:", error);
      });
    }
    return result.state;
  }
  dismiss(): SidebarBrowserControlState {
    return this.control.dismiss(this.state.url);
  }
  refreshThinkingHold(threadId: string): void {
    this.control.refreshThinkingHold(threadId, this.getFallbackUrl);
  }
  settleThinkingHold(threadId: string): boolean {
    return this.control.settleThinkingHold(threadId, this.state.url);
  }
  handbackOnTurnStart(threadId: string): boolean {
    return this.control.handbackOnTurnStart(threadId, this.state.url);
  }
  invalidateThreadControl(threadId: string): boolean {
    return this.control.invalidateThreadControl(threadId, this.state.url);
  }

  private releaseAgentHeldInput(): void {
    releaseAgentHeldPageInput(this.page, this.agentHeldKeys, this.agentHeldButtons);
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
      touch: true,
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
      this.elementPicker.detach(viewer);
      viewer.direct?.dispose();
      this.selectPopups.clearViewer(viewer);
      this.releaseInput(viewer);
      if (!this.hasVisibleViewer()) this.selectPopups.clear();
      if (this.viewers.size === 0) this.detachedAt = this.nowFn();
      if (!this.hasTouchVisibleViewer()) this.editables.pause();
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
    this.broadcast({ type: "open", url });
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
    this.selectPopups.clear();
    this.elementPicker.invalidate("closed");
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
        } else if (message.action === "dismiss") {
          this.dismiss();
        }
        return;
      case "visible": {
        const nextTouch = message.touch ?? true;
        if (viewer.visible === message.visible && viewer.touch === nextTouch) return;
        const visibilityChanged = viewer.visible !== message.visible;
        const hadTouch = this.hasTouchVisibleViewer();
        viewer.visible = message.visible;
        viewer.touch = nextTouch;
        const hasTouch = this.hasTouchVisibleViewer();
        if (viewer.visible && viewer.touch) this.send(viewer, this.editables.current);
        if (!viewer.visible) {
          viewer.pending = undefined;
          viewer.delivery = new SidebarBrowserDelivery();
          if (!this.hasVisibleViewer()) this.selectPopups.clear();
        }
        if (!hasTouch) this.editables.pause();
        else if (!hadTouch) this.editables.refresh();
        if (visibilityChanged) {
          this.adapt();
          void this.updateCasting(viewer.visible);
        }
        return;
      }
      case "viewport":
        this.selectPopups.clear();
        this.inputBatcher.seal();
        void this.resizeFromViewer(viewer, message);
        return;
      case "navigate":
        this.primaryViewer = viewer;
        this.touchLease();
        if (this.isDrivingForTakeover() || this.controlMode === "awaiting_user")
          this.takeover("navigation");
        this.selectPopups.clear();
        this.inputBatcher.seal();
        void this.navigate(message.url);
        return;
      case "back":
      case "forward":
      case "reload":
        this.primaryViewer = viewer;
        this.touchLease();
        if (this.isDrivingForTakeover() || this.controlMode === "awaiting_user")
          this.takeover("navigation");
        this.selectPopups.clear();
        this.inputBatcher.seal();
        void this.history(message.type);
        return;
      case "select-dismiss":
        this.selectPopups.dismiss(message.id);
        return;
      case "picker-inspect":
      case "picker-cancel":
        this.elementPicker.handle(viewer, message);
        return;
      default: {
        if (this.isDrivingForTakeover()) {
          this.releaseHeldInputIfMatching(viewer, message);
          return;
        }
        if (this.controlMode === "awaiting_user") {
          if (message.type === "mouse" && message.action === "down") this.takeover("pointer_input");
          else if ((message.type === "key" && message.action === "down") || message.type === "text")
            this.takeover("keyboard_input");
        }
        const isUserActivity =
          (message.type === "mouse" && message.action === "down") ||
          message.type === "wheel" ||
          message.type === "select-option" ||
          (message.type === "key" && message.action === "down") ||
          message.type === "text";
        if (isUserActivity) {
          this.primaryViewer = viewer;
          this.touchLease();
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
      await this.idleLifecycle.resume();
    } catch (error) {
      this.fail(message(error));
      return;
    }
    this.editables.invalidate();
    this.elementPicker.invalidate("navigation");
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
    await this.idleLifecycle.resume();
    this.publish({ ...this.state, error: undefined });
    this.editables.invalidate();
    this.elementPicker.invalidate("navigation");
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
    this.lastMousePosition = undefined;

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
        this.selectPopups.clear();
        this.pageInstanceIdValue = undefined;
        this.lastSnapshotValue = undefined;
        this.lastMousePosition = undefined;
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
        this.invalidateDocumentState();
        if (frame === page.mainFrame()) {
          if (this.dialogManagerValue?.hasPendingDialog) {
            void this.dialogManagerValue.clear("navigation_committed");
          }
          this.elementPicker.invalidate("navigation");
          this.resetPictureQuality();
          void this.updateCasting();
          void this.observe();
        }
      });
      bindPage("frameattached", () => this.invalidateDocumentState());
      bindPage("framedetached", () => this.invalidateDocumentState());
      bindPage("load", () => {
        this.editables.refresh();
        void this.observe();
      });
      bindPage("close", () => {
        if (this.page !== page) return;
        this.elementPicker.invalidate("closed");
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
      bindPage("download", (dl: Download) => {
        void this.tabOptions.downloads?.handleDownload(this.key, dl, (e) => this.broadcast(e));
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
    if (this.viewportOwner === "agent" || this.viewportModeValue === "fixed") {
      if (viewer.visible) void this.updateCasting();
      return;
    }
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
    this.invalidateDocumentState();
    this.elementPicker.invalidate("resize");
    await this.emulate();
    this.adapt();
    await this.updateCasting(true);
  }

  private async emulate(): Promise<void> {
    const cdp = this.cdp;
    if (cdp === undefined) return;
    this.touchEmulationActive = await applyTabDeviceEmulation({
      cdp,
      viewport: this.viewport,
      devicePreset: this.devicePresetValue,
      touchEmulationActive: this.touchEmulationActive,
      ...(this.tabOptions.getDefaultUserAgent === undefined
        ? {}
        : { getDefaultUserAgent: this.tabOptions.getDefaultUserAgent }),
    });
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
    await this.idleLifecycle.resume();
    if (this.cdp !== cdp || this.closed || !this.hasVisibleViewer()) return;
    this.titlePoll ??= setInterval(() => {
      void this.observe();
    }, TITLE_POLL_MS);
    const displayScale = computeVisibleDisplayScale(
      viewport,
      [...this.viewers].filter((viewer) => viewer.visible).map((viewer) => viewer.viewport),
    );
    const targetSize = computeCastDimensions(viewport, mode, this.quality, displayScale);
    if (
      casting?.viewport === viewport &&
      casting.mode === mode &&
      casting.width === targetSize.width &&
      casting.height === targetSize.height
    ) {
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
    const next = new SidebarBrowserCast(castCdp, viewport, mode, this.quality, displayScale);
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

  private hasTouchVisibleViewer(): boolean {
    for (const viewer of this.viewers) if (viewer.visible && viewer.touch) return true;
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
        this.lastMousePosition = await applySidebarBrowserInput(
          page,
          viewer,
          message,
          this.selectPopups,
          this.lastMousePosition,
        );
      })
      .catch(() => undefined);
  }

  /** Release keys and mouse buttons held by viewers when control shifts to the Agent. */
  private releaseAllViewerHeldInput(): void {
    const page = this.page;
    this.inputBatcher.seal();
    this.input = this.input
      .then(() => releaseAllViewersHeldInput(page, () => this.page === page, this.viewers))
      .catch(() => undefined);
  }

  private releaseHeldInputIfMatching(viewer: Viewer, message: SidebarBrowserClientMessage): void {
    const release = matchHeldInputRelease(viewer, message);
    if (release === null) return;
    const page = this.page;
    this.inputBatcher.seal();
    this.input = this.input
      .then(() =>
        releaseMatchingViewerInput(
          page,
          () => this.page === page,
          viewer,
          [...this.viewers],
          release,
        ),
      )
      .catch(() => undefined);
  }

  private invalidateDocumentState(): void {
    this.editables.invalidate();
    this.selectPopups.clear();
  }

  /** Release only this viewer's held input, after all its already queued events. */
  private releaseInput(viewer: Viewer): void {
    const page = this.page;
    this.inputBatcher.seal();
    this.input = this.input
      .then(() =>
        releaseDisconnectedViewerInput(page, () => this.page === page, viewer, [...this.viewers]),
      )
      .catch(() => undefined);
  }

  private publish(state: SidebarBrowserState): void {
    this.state = state;
    const serialized = JSON.stringify(state);
    if (serialized === this.sentState) return;
    this.sentState = serialized;
    this.broadcast(state);
  }

  private broadcast(message: SidebarBrowserServerMessage): void {
    for (const viewer of this.viewers) this.send(viewer, message);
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
