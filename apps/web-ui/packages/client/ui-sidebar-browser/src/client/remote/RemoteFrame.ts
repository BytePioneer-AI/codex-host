/** Navigation of a tab that lives in the browser on the CodexHost machine, over one WebSocket. */
import { createSnapshotStore, type SnapshotStore } from "@deepseek-ai/dsh-client-store";
import { parseSidebarBrowserAnnotated } from "@codexhost/shared-contracts/browser-annotation";
import {
  decodeSidebarBrowserFrameHeader,
  parseSidebarBrowserAnnotateState,
  parseSidebarBrowserClosedMessage,
  parseSidebarBrowserControlState,
  parseSidebarBrowserDownloadEvent,
  parseSidebarBrowserOpenMessage,
  isSidebarBrowserRemoteSessionId,
  parseSidebarBrowserHostMessage,
  parseSidebarBrowserSelectPopup,
  parseSidebarBrowserTransport,
  parseSidebarBrowserUnavailableMessage,
  type SidebarBrowserClientMessage,
  type SidebarBrowserControlState,
  type SidebarBrowserDownloadEvent,
  type SidebarBrowserDownloadEventHandler,
  type SidebarBrowserForwardResponse,
  type SidebarBrowserFrameHeader,
  type SidebarBrowserServerMessage,
  type SidebarBrowserState,
  type SidebarBrowserTakeoverReason,
  type SidebarBrowserTransport,
  type SidebarBrowserUnavailableMessage,
} from "@codexhost/shared-contracts/sidebar-browser";
import {
  emptyBrowserFrame,
  type BrowserFrame,
  type BrowserFrameState,
  type BrowserStreamMetrics,
} from "../browser/BrowserFrame.ts";
import type { BrowserPageOptions } from "../browser/BrowserPage.ts";
import { browserAddressCheckpoint, currentBrowserTarget } from "../browser/BrowserPersistence.ts";
import { parseBrowserAddress, type BrowserTarget } from "../browser/url.ts";
import {
  isCollabTabKey,
  isPopupTabKey,
  type SidebarBrowserCollabStore,
} from "../collab/collab-store.ts";
import { DirectFrames } from "./DirectFrames.ts";
import type { DirectSession } from "./DirectSession.ts";
import {
  dispatchSidebarBrowserDownloadEvent,
  sidebarBrowserDownloadUrl,
  type DispatchSidebarBrowserDownloadEventOptions,
  type RemoteDownloadHandler,
} from "./downloads.ts";
import {
  isLocalBrowserHostname,
  isLoopbackNavigationUrl,
  requestSidebarBrowserForward,
} from "./port-forward.ts";
import type { RemotePresentation } from "./RemotePresentation.ts";
import { sidebarBrowserSocketUrl } from "./socket-url.ts";

const MAX_RETRY_MS = 8000;

export interface RemoteFrameForwardOptions {
  readonly sessionId: string;
  readonly resolveForward?: typeof requestSidebarBrowserForward;
  readonly isLocalOrigin?: () => boolean;
}

export interface RemoteFrameStreamOptions {
  /** Skip local loopback iframe forwarding and keep this tab on the streamed canvas. */
  readonly forceStream?: boolean;
  /** Marks the tab as an Agent-collaborative stream tab. */
  readonly collabTab?: boolean;
  /** True when the server-side collaborative page was created by an Agent. */
  readonly createdByAgent?: boolean;
  /** Attach to an existing server-side page without issuing an initial navigate message. */
  readonly attachOnly?: boolean;
  /** Owning chat session id for syncing live control state into the client collab store. */
  readonly sessionId?: string;
  /** Optional shared collab store for multi-tab indicators and composer takeover dock. */
  readonly collabStore?: SidebarBrowserCollabStore;
  /** Optional callback triggered on touch-initiated takeover (e.g. mobile haptic feedback). */
  readonly onTouchTakeover?: () => void;
  /** Optional lifecycle handler for `started` / `completed` / `failed` host-side downloads. */
  readonly onDownloadEvent?: SidebarBrowserDownloadEventHandler;
  /** Optional upper-layer callback invoked when a host-side download completes (fallback if no lifecycle handler). */
  readonly onRemoteDownload?: RemoteDownloadHandler;
  /** Optional overrides for remote download dispatch (used by unit tests). */
  readonly downloadDispatch?: Omit<
    DispatchSidebarBrowserDownloadEventOptions,
    "onRemoteDownload" | "onDownloadEvent"
  >;
}

interface ActiveForwardState {
  readonly target: BrowserTarget;
  readonly localUrl: string;
  readonly externalUrl: string;
  readonly localPort: number;
  readonly remotePort: number;
  readonly remapped: boolean;
  readonly scope: "local" | "remote";
  readonly hostName?: string;
  readonly reloadNonce: number;
}

interface PendingDraw {
  readonly socket: WebSocket;
  readonly data: ArrayBuffer;
  readonly direct?: DirectFrames;
  readonly header: SidebarBrowserFrameHeader;
}

interface PendingStreamNavigation {
  readonly url: string;
  sawLoading: boolean;
  awaitingInitialState: boolean;
  fromEmptyTab: boolean;
}

function normalizeComparableUrl(rawUrl: string): string {
  const parsed = parseBrowserAddress(rawUrl);
  if (parsed.ok) return parsed.target.url;
  try {
    return new URL(rawUrl).href;
  } catch {
    return rawUrl;
  }
}

/** Owns the connection; the server owns the page, its history and its lifetime between connects. */
export class RemoteFrame implements BrowserFrame {
  private readonly store: SnapshotStore<BrowserFrameState>;
  private socket: WebSocket | undefined;
  private retryMs = 500;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** Navigation requested while disconnected, sent once the connection opens. */
  private queued: SidebarBrowserClientMessage | undefined;
  private checkpoint: BrowserTarget | undefined;
  private revision = 0;
  private drawActive = false;
  private pendingDraw: PendingDraw | undefined;
  private presented = 0;
  private direct: DirectFrames | undefined;
  private directAllowed: boolean;
  private lastBinding = 0;
  private unsubscribeDirect: (() => void) | undefined;
  private navigationToken = 0;
  private forwardAbort: AbortController | undefined;
  private pendingForwardTarget: BrowserTarget | undefined;
  private activeForward: ActiveForwardState | undefined;
  private readonly forceStream: boolean;
  private collabTab: boolean;
  private createdByAgent: boolean | undefined;
  private readonly sessionId: string | undefined;
  private readonly collabStore: SidebarBrowserCollabStore | undefined;
  private readonly onDownloadEvent: SidebarBrowserDownloadEventHandler | undefined;
  private readonly onRemoteDownload: RemoteDownloadHandler | undefined;
  private readonly downloadDispatch:
    | Omit<DispatchSidebarBrowserDownloadEventOptions, "onRemoteDownload" | "onDownloadEvent">
    | undefined;
  private readonly completedDownloadIds = new Set<string>();
  private readonly attachOnly: boolean;
  private optimisticTakeoverBaseRevision: number | undefined;
  private unregisterCollabControl: (() => void) | undefined;
  private pendingAnnotate = false;
  private pendingNavigation: PendingStreamNavigation | undefined;
  private receivedStateOnSocket = false;
  private remoteClosed = false;
  private pendingUnavailable: SidebarBrowserUnavailableMessage | undefined;
  private awaitingInitialState = false;
  private suspended = false;
  private disposed = false;

  /**
   * @param options - saved address, persistence and window-opening callback.
   * @param key - server-side tab identity, stable across reloads of this viewer.
   * @param presentation - canvas and input capture.
   */
  constructor(
    private readonly options: BrowserPageOptions,
    private readonly key: string,
    private readonly presentation: RemotePresentation,
    private readonly directSession: DirectSession,
    private readonly forward?: RemoteFrameForwardOptions,
    streamOptions?: RemoteFrameStreamOptions,
  ) {
    this.checkpoint = currentBrowserTarget(options.initial);
    this.attachOnly =
      streamOptions?.attachOnly === true ||
      options.attachOnly === true ||
      options.initial?.attachOnly === true ||
      isPopupTabKey(key);
    this.collabTab =
      streamOptions?.collabTab === true ||
      options.collabTab === true ||
      options.initial?.collabTab === true ||
      isCollabTabKey(key);
    this.forceStream = streamOptions?.forceStream === true || this.collabTab || this.attachOnly;
    this.sessionId = streamOptions?.sessionId ?? forward?.sessionId;
    this.directAllowed = !isSidebarBrowserRemoteSessionId(this.sessionId);
    this.collabStore = streamOptions?.collabStore;
    this.onDownloadEvent = streamOptions?.onDownloadEvent;
    this.onRemoteDownload = streamOptions?.onRemoteDownload;
    this.downloadDispatch = streamOptions?.downloadDispatch;
    const initialSummary = this.collabStore?.getSnapshot().byKey.get(key);
    this.createdByAgent =
      streamOptions?.createdByAgent ??
      options.createdByAgent ??
      options.initial?.createdByAgent ??
      initialSummary?.createdByAgent;
    const seedUrl = this.attachOnly
      ? (options.initialDisplayUrl ?? initialSummary?.displayUrl ?? this.checkpoint?.url)
      : undefined;
    const parsedSeed = seedUrl === undefined ? undefined : parseBrowserAddress(seedUrl);
    const initialTarget = parsedSeed?.ok
      ? {
          ...parsedSeed.target,
          title: initialSummary?.title || this.checkpoint?.title || parsedSeed.target.title,
        }
      : undefined;
    this.store = createSnapshotStore({
      ...emptyBrowserFrame(),
      ...(initialTarget === undefined
        ? {}
        : { target: initialTarget, address: "observed" as const }),
      collabTab: this.collabTab,
      carrierKind: "stream",
      annotating: false,
      annotateSupported: true,
    });
    this.unregisterCollabControl = this.collabStore?.registerFrameControl(this.key, {
      takeover: () => {
        this.takeover("manual_button");
      },
      handback: () => {
        this.handback();
      },
      dismiss: () => {
        this.dismiss();
      },
    });
    if (!this.canAttemptForward()) {
      this.connect();
    }
  }

  getSnapshot = (): BrowserFrameState => this.store.getSnapshot();
  subscribe = (listener: () => void): (() => void) => this.store.subscribe(listener);

  /** @param message - viewer input or state; dropped while disconnected or shielded. */
  send(message: SidebarBrowserClientMessage): void {
    if (
      this.store.getSnapshot().agentControl?.mode === "agent_driving" &&
      (message.type === "mouse" ||
        message.type === "wheel" ||
        message.type === "key" ||
        message.type === "text")
    ) {
      // Allow key/button releases through so modifiers held before agent_driving never stick.
      const isRelease =
        (message.type === "key" && message.action === "up") ||
        (message.type === "mouse" && message.action === "up");
      if (!isRelease) return;
    }
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  loadUrl(target: BrowserTarget): void {
    const token = ++this.navigationToken;
    this.pendingAnnotate = false;
    this.pendingNavigation = undefined;
    this.setAnnotatingState(false);
    this.cancelPendingForward();
    if (this.canAttemptForward() && isLoopbackNavigationUrl(target.url)) {
      this.resolveAndOpenLoopback(token, target, 0);
      return;
    }
    this.navigateViaStream(target);
  }

  goBack(): void {
    if (this.activeForward !== undefined) return;
    this.pendingAnnotate = false;
    this.pendingNavigation = undefined;
    this.setAnnotatingState(false);
    this.clearSelectPopup();
    this.command({ type: "back" });
  }

  goForward(): void {
    if (this.activeForward !== undefined) return;
    this.pendingAnnotate = false;
    this.pendingNavigation = undefined;
    this.setAnnotatingState(false);
    this.clearSelectPopup();
    this.command({ type: "forward" });
  }

  reload(): void {
    this.pendingAnnotate = false;
    this.pendingNavigation = undefined;
    this.setAnnotatingState(false);
    if (this.activeForward !== undefined) {
      const token = ++this.navigationToken;
      this.cancelPendingForward();
      this.resolveAndOpenLoopback(
        token,
        this.activeForward.target,
        this.activeForward.reloadNonce + 1,
      );
      return;
    }
    const current = this.store.getSnapshot();
    if (current.unavailable !== undefined) {
      this.disconnectStream();
      if (current.target !== undefined) {
        this.loadUrl(current.target);
        return;
      }
      this.store.set({ ...current, unavailable: undefined, error: undefined });
      this.retryMs = 500;
      this.connect();
      return;
    }
    const target = current.target;
    if (target === undefined) return;
    this.clearSelectPopup();
    if (current.address === "requested") this.loadUrl(target);
    else this.command({ type: "reload" });
  }

  /** Reattach the stream when this tab remounts after switching back to its session. */
  handlePresentationMounted(): void {
    if (!this.suspended || this.disposed) return;
    this.suspended = false;
    const pendingForward = this.pendingForwardTarget;
    if (pendingForward !== undefined) {
      this.pendingForwardTarget = undefined;
      this.loadUrl(pendingForward);
      return;
    }
    if (this.activeForward !== undefined) return;
    const current = this.store.getSnapshot();
    if (current.unavailable?.retriable === false) return;
    if (current.target !== undefined || !this.canAttemptForward()) {
      this.ensureStreamConnected();
    }
  }

  /** Release the active WebSocket when unmounted (e.g. switching away from this session). */
  handlePresentationUnmounted(): void {
    if (this.disposed) return;
    this.suspended = true;
    this.cancelPendingForward();
    this.disconnectStream();
  }

  switchToStream(): void {
    const forwarded = this.activeForward;
    if (forwarded === undefined) return;
    this.navigationToken += 1;
    this.pendingForwardTarget = undefined;
    this.cancelPendingForward();
    this.navigateViaStream(forwarded.target);
  }

  setAnnotate(enabled: boolean): void {
    if (this.disposed) return;
    const current = this.store.getSnapshot();
    if (!enabled) {
      this.pendingAnnotate = false;
      this.setAnnotatingState(false);
      if (this.socket?.readyState === WebSocket.OPEN) {
        this.send({ type: "annotate", enabled: false });
      }
      return;
    }
    if (current.agentControl?.mode === "agent_driving") return;
    if (this.activeForward !== undefined) {
      this.pendingAnnotate = true;
      this.switchToStream();
      return;
    }
    if (this.canEnableAnnotateNow(current)) {
      this.pendingAnnotate = false;
      this.send({ type: "annotate", enabled: true });
      return;
    }
    this.pendingAnnotate = true;
  }

  /** Update displayed canvas scale metrics reported by `RemotePresentation`. */
  updateStreamMetrics(metrics: BrowserStreamMetrics | undefined): void {
    if (this.disposed) return;
    const current = this.store.getSnapshot();
    const nextScale = metrics !== undefined && metrics.scale < 0.995 ? metrics.scale : undefined;
    if (current.streamScale === nextScale && current.streamMetrics === metrics) return;
    this.store.set({
      ...current,
      streamScale: nextScale,
      streamMetrics: metrics,
    });
  }

  takeover(reason: SidebarBrowserTakeoverReason = "manual_button"): void {
    if (this.disposed) return;
    this.send({ type: "control", action: "takeover" });
    this.applyOptimisticTakeover(reason);
  }

  selectOption(popupId: number, optionIndex: number): void {
    if (this.disposed) return;
    this.clearSelectPopup();
    this.send({ type: "select-option", id: popupId, index: optionIndex });
  }

  dismissSelectPopup(popupId?: number): void {
    if (this.disposed) return;
    const activeId = popupId ?? this.store.getSnapshot().selectPopup?.id;
    this.clearSelectPopup();
    if (activeId !== undefined) {
      this.send({ type: "select-dismiss", id: activeId });
    }
  }

  handback(): void {
    if (this.disposed) return;
    this.optimisticTakeoverBaseRevision = undefined;
    this.send({ type: "control", action: "handback" });
    this.applyOptimisticIdle();
  }

  dismiss(): void {
    if (this.disposed) return;
    this.optimisticTakeoverBaseRevision = undefined;
    this.send({ type: "control", action: "dismiss" });
    this.applyOptimisticIdle();
  }

  private applyOptimisticIdle(): void {
    const current = this.store.getSnapshot();
    const previous = current.agentControl;
    if (
      previous === undefined ||
      (previous.mode !== "user_control" && previous.mode !== "awaiting_user")
    ) {
      return;
    }
    const boundThreadId =
      previous.mode === "awaiting_user" ? previous.threadId : previous.previousThreadId;
    const boundAgentLabel =
      previous.mode === "awaiting_user" ? previous.agentLabel : previous.previousAgentLabel;
    const nextControl: SidebarBrowserControlState = {
      type: "control-state",
      mode: "idle",
      revision: previous.revision,
      collabTab: previous.collabTab || this.collabTab,
      ...(boundThreadId === undefined ? {} : { boundThreadId }),
      ...(boundAgentLabel === undefined ? {} : { boundAgentLabel }),
      ...(current.target?.url === undefined ? {} : { displayUrl: current.target.url }),
      canHandback: false,
    };
    this.store.set({ ...current, agentControl: nextControl });
    this.collabStore?.reportLocalControlState(this.key, this.sessionId, nextControl, {
      url: current.target?.url,
      title: current.target?.title,
    });
  }

  /** The server keeps the page briefly so a reopened viewer of this tab reattaches. */
  dispose(): Promise<void> {
    this.disposed = true;
    this.pendingAnnotate = false;
    this.navigationToken += 1;
    this.pendingForwardTarget = undefined;
    this.cancelPendingForward();
    this.activeForward = undefined;
    this.unregisterCollabControl?.();
    this.unregisterCollabControl = undefined;
    this.disconnectStream();
    this.presentation.dispose();
    return Promise.resolve();
  }

  private canAttemptForward(): boolean {
    if (this.forceStream || this.collabTab) return false;
    if (this.forward === undefined) return false;
    const checkLocal =
      this.forward.isLocalOrigin ??
      (() => typeof location !== "undefined" && isLocalBrowserHostname(location.hostname));
    return checkLocal();
  }

  private applyOptimisticTakeover(reason: SidebarBrowserTakeoverReason): void {
    const current = this.store.getSnapshot();
    const previous = current.agentControl;
    if (previous?.mode !== "agent_driving" && previous?.mode !== "awaiting_user") return;
    this.optimisticTakeoverBaseRevision = previous.revision;
    const nextControl: SidebarBrowserControlState = {
      type: "control-state",
      mode: "user_control",
      revision: previous.revision,
      collabTab: previous.collabTab || this.collabTab,
      reason,
      previousThreadId: previous.threadId,
      previousAgentLabel: previous.agentLabel,
      tookOverAt: Date.now(),
      canHandback: true,
      canResume: true,
      ...(previous.mode === "awaiting_user" ? { handoffReason: previous.reason } : {}),
    };
    this.store.set({
      ...current,
      agentControl: nextControl,
      collabTab: nextControl.collabTab,
    });
    this.collabStore?.reportLocalControlState(this.key, this.sessionId, nextControl, {
      url: current.target?.url,
      title: current.target?.title,
    });
  }

  private cancelPendingForward(): void {
    this.forwardAbort?.abort();
    this.forwardAbort = undefined;
  }

  private resolveAndOpenLoopback(token: number, target: BrowserTarget, reloadNonce: number): void {
    this.store.set({
      ...this.store.getSnapshot(),
      target,
      address: "requested",
      loading: true,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
      unavailable: undefined,
      externalUrl: this.activeForward?.externalUrl,
      portForward:
        this.activeForward === undefined
          ? undefined
          : {
              localUrl: this.activeForward.localUrl,
              localPort: this.activeForward.localPort,
              remotePort: this.activeForward.remotePort,
              remapped: this.activeForward.remapped,
              scope: this.activeForward.scope,
              ...(this.activeForward.hostName === undefined
                ? {}
                : { hostName: this.activeForward.hostName }),
            },
    });
    this.persist(target);

    const abort = new AbortController();
    this.forwardAbort = abort;
    this.pendingForwardTarget = target;
    const resolveForward = this.forward?.resolveForward ?? requestSidebarBrowserForward;
    const sessionId = this.forward?.sessionId ?? "";

    void resolveForward(sessionId, target.url, abort.signal).then((result) => {
      if (
        this.disposed ||
        abort.signal.aborted ||
        this.suspended ||
        token !== this.navigationToken
      ) {
        return;
      }
      if (this.forwardAbort === abort) this.forwardAbort = undefined;
      if (this.pendingForwardTarget === target) this.pendingForwardTarget = undefined;
      if (result.mode === "forwarded") {
        this.enterForwardedMode(token, target, result, reloadNonce);
      } else {
        this.navigateViaStream(target);
      }
    });
  }

  private enterForwardedMode(
    token: number,
    requestedTarget: BrowserTarget,
    result: Extract<SidebarBrowserForwardResponse, { readonly mode: "forwarded" }>,
    reloadNonce: number,
  ): void {
    this.pendingAnnotate = false;
    this.setAnnotatingState(false);
    this.disconnectStream();
    const scope = result.scope ?? "remote";
    const parsedDisplay = parseBrowserAddress(result.displayUrl);
    const displayTarget = parsedDisplay.ok ? parsedDisplay.target : requestedTarget;
    const externalUrl = scope === "local" ? displayTarget.url : result.localUrl;
    this.activeForward = {
      target: displayTarget,
      localUrl: result.localUrl,
      externalUrl,
      localPort: result.localPort,
      remotePort: result.remotePort,
      remapped: result.remapped,
      scope,
      ...(result.hostName === undefined ? {} : { hostName: result.hostName }),
      reloadNonce,
    };
    this.store.set({
      ...this.store.getSnapshot(),
      target: displayTarget,
      address: "requested",
      loading: true,
      canGoBack: false,
      canGoForward: false,
      error: undefined,
      unavailable: undefined,
      remoteHost: undefined,
      sandboxEnabled: undefined,
      externalUrl,
      carrierKind: "forwarded",
      streamScale: undefined,
      streamMetrics: undefined,
      selectPopup: undefined,
      portForward: {
        localUrl: result.localUrl,
        localPort: result.localPort,
        remotePort: result.remotePort,
        remapped: result.remapped,
        scope,
        ...(result.hostName === undefined ? {} : { hostName: result.hostName }),
      },
    });
    this.persist(displayTarget);
    this.presentation.setNativeIframe({
      localUrl: result.localUrl,
      title: displayTarget.title,
      reloadNonce,
      onLoad: () => {
        if (this.disposed || token !== this.navigationToken) return;
        const current = this.store.getSnapshot();
        this.store.set({ ...current, address: "observed", loading: false, error: undefined });
      },
      onError: () => {
        if (this.disposed || token !== this.navigationToken) return;
        const current = this.store.getSnapshot();
        this.store.set({
          ...current,
          loading: false,
          error: { code: undefined, description: undefined },
        });
      },
    });
  }

  private navigateViaStream(target: BrowserTarget): void {
    this.remoteClosed = false;
    this.pendingForwardTarget = undefined;
    this.activeForward = undefined;
    this.presentation.setNativeIframe(undefined);
    this.presentation.setAnnotating?.(false);
    const current = this.store.getSnapshot();
    this.store.set({
      ...current,
      target,
      address: "requested",
      loading: true,
      error: undefined,
      unavailable: undefined,
      externalUrl: undefined,
      portForward: undefined,
      selectPopup: undefined,
      annotating: false,
      annotateSupported: true,
      carrierKind: "stream",
    });
    this.persist(target);
    this.retryMs = 500;
    if (this.retryTimer !== undefined) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
    }
    if (
      this.pendingUnavailable !== undefined ||
      (this.socket !== undefined &&
        (this.socket.readyState === WebSocket.CLOSING ||
          this.socket.readyState === WebSocket.CLOSED))
    ) {
      this.disconnectStream();
    }
    this.ensureStreamConnected();
    this.pendingNavigation = {
      url: normalizeComparableUrl(target.url),
      sawLoading: false,
      awaitingInitialState: !this.receivedStateOnSocket,
      fromEmptyTab: false,
    };
    this.awaitingInitialState = false;
    this.command({ type: "navigate", url: target.url });
  }

  private ensureStreamConnected(): void {
    if (
      this.disposed ||
      this.suspended ||
      this.socket !== undefined ||
      this.retryTimer !== undefined
    )
      return;
    this.connect();
  }

  private disconnectStream(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.queued = undefined;
    this.pendingDraw = undefined;
    this.pendingNavigation = undefined;
    this.receivedStateOnSocket = false;
    this.pendingUnavailable = undefined;
    this.awaitingInitialState = false;
    this.detachDirect();
    const socket = this.socket;
    this.socket = undefined;
    socket?.close(1000);
    this.presentation.setEditables(undefined);
    this.setAnnotatingState(false);
    this.clearSelectPopup();
  }

  private command(message: SidebarBrowserClientMessage): void {
    if (this.socket?.readyState === WebSocket.OPEN) this.send(message);
    else this.queued = message;
  }

  private connect(): void {
    if (this.disposed || this.suspended) return;
    const url = sidebarBrowserSocketUrl({
      tab: this.key,
      ...(this.forward?.sessionId === undefined ? {} : { sessionId: this.forward.sessionId }),
    });
    const socket = new WebSocket(url);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.receivedStateOnSocket = false;
    this.pendingDraw = undefined;
    this.pendingUnavailable = undefined;
    this.awaitingInitialState = false;
    this.presented = 0;
    this.lastBinding = 0;
    socket.addEventListener("open", () => {
      if (this.socket !== socket) return;
      for (const message of this.presentation.current) this.send(message);
      const queued = this.queued;
      this.queued = undefined;
      if (queued !== undefined) {
        this.send(queued);
      } else {
        const current = this.store.getSnapshot();
        if (
          current.target !== undefined &&
          current.address === "requested" &&
          this.activeForward === undefined
        ) {
          this.send({ type: "navigate", url: current.target.url });
        } else {
          this.awaitingInitialState =
            current.target !== undefined && this.activeForward === undefined;
        }
      }
      this.flushPendingAnnotateIfReady();
      if (this.directAllowed) {
        this.subscribeDirect(socket);
      }
    });
    socket.addEventListener("message", (event: MessageEvent<ArrayBuffer | string>) => {
      if (this.socket !== socket) return;
      if (typeof event.data === "string") {
        this.receive(JSON.parse(event.data) as SidebarBrowserServerMessage);
        return;
      }
      this.draw(socket, event.data);
    });
    socket.addEventListener("close", (event) => {
      if (this.socket !== socket || this.disposed || this.remoteClosed) return;
      this.socket = undefined;
      this.receivedStateOnSocket = false;
      this.pendingNavigation = undefined;
      this.detachDirect();
      this.presentation.setEditables(undefined);
      this.pendingAnnotate = false;
      this.setAnnotatingState(false);
      this.clearSelectPopup();
      const unavailable = this.pendingUnavailable;
      this.pendingUnavailable = undefined;
      if (unavailable !== undefined) {
        if (unavailable.retriable && !this.suspended) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            this.connect();
          }, this.retryMs);
          this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
        }
        return;
      }
      const current = this.store.getSnapshot();
      if (current.target !== undefined)
        this.store.set({
          ...current,
          loading: false,
          error: {
            code: undefined,
            description: event.code === 1013 ? event.reason : undefined,
            disconnected: event.code !== 1013,
          },
        });
      if (!this.suspended) {
        this.retryTimer = setTimeout(() => {
          this.retryTimer = undefined;
          this.connect();
        }, this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, MAX_RETRY_MS);
      }
    });
  }

  private subscribeDirect(socket: WebSocket): void {
    this.unsubscribeDirect = this.directSession.subscribe((ready) => {
      if (this.socket !== socket) return;
      const released = this.clearDirect();
      if (released !== undefined) this.send({ type: "transport", binding: released });
      if (!ready) return;
      try {
        const frames = new DirectFrames(
          ready,
          this.key,
          () => {
            if (this.direct !== frames) return;
            const binding = ++this.lastBinding;
            frames.binding = binding;
            this.send({ type: "transport", peer: ready.peer, binding });
          },
          ({ data, header }) => this.draw(socket, data, frames, header),
        );
        this.direct = frames;
      } catch {
        ready.failed("frames-open");
      }
    });
  }

  private clearDirect(): number | undefined {
    const frames = this.direct;
    this.direct = undefined;
    frames?.dispose();
    return frames?.binding;
  }

  private detachDirect(): void {
    this.unsubscribeDirect?.();
    this.unsubscribeDirect = undefined;
    this.clearDirect();
  }

  private transport(message: SidebarBrowserTransport): void {
    const frames = this.direct;
    if (frames?.binding !== message.binding) return;
    if (message.via === "direct") frames.confirm(message.from);
    else {
      this.clearDirect(); // The server already switched this tab back.
      if (frames.bound) frames.ready.failed("frames-fallback");
    }
  }

  private draw(
    socket: WebSocket,
    data: ArrayBuffer,
    direct?: DirectFrames,
    frameHeader?: SidebarBrowserFrameHeader,
  ): void {
    const isActiveRoute = (s: WebSocket, d?: DirectFrames): boolean =>
      this.socket === s && (!d || this.direct === d);
    if (!isActiveRoute(socket, direct)) return;
    let header: SidebarBrowserFrameHeader;
    try {
      header = frameHeader ?? decodeSidebarBrowserFrameHeader(data);
    } catch {
      if (direct) direct.ready.failed("frame-decode");
      else socket.close();
      return;
    }
    this.retryMs = 500;
    const incoming: PendingDraw = {
      socket,
      data,
      ...(direct === undefined ? {} : { direct }),
      header,
    };
    const previous = this.pendingDraw;
    if (previous !== undefined) {
      const sameRoute = previous.socket === socket && previous.direct === direct;
      if (sameRoute && incoming.header.sequence <= previous.header.sequence) {
        this.ackFrame(incoming);
        return;
      }
      if (isActiveRoute(previous.socket, previous.direct)) {
        this.ackFrame(previous);
      }
    }
    this.pendingDraw = incoming;
    if (!this.drawActive) void this.drainDrawQueue();
  }

  private async drainDrawQueue(): Promise<void> {
    this.drawActive = true;
    try {
      while (this.pendingDraw !== undefined) {
        const item = this.pendingDraw;
        this.pendingDraw = undefined;
        const current = (): boolean =>
          this.socket === item.socket && (!item.direct || this.direct === item.direct);
        if (!current()) continue;
        try {
          if (item.header.sequence > this.presented) {
            await this.presentation.draw(item.data, item.header, current);
            if (!current()) continue;
            this.presented = item.header.sequence;
          }
          if (current()) this.ackFrame(item);
        } catch {
          if (!current()) continue;
          if (item.direct) item.direct.ready.failed("frame-decode");
          else item.socket.close();
        }
      }
    } finally {
      this.drawActive = false;
    }
  }

  private ackFrame(item: PendingDraw): void {
    if (this.socket !== item.socket) return;
    if (item.direct) {
      if (this.direct === item.direct) item.direct.acknowledge(item.header.sequence);
    } else {
      this.send({ type: "ack", sequence: item.header.sequence });
    }
  }

  private receive(message: SidebarBrowserServerMessage): void {
    if (message.type === "host") {
      const host = parseSidebarBrowserHostMessage(message);
      if (!host) return;
      if (host.directAllowed === false) {
        this.directAllowed = false;
        this.detachDirect();
      }
      if (host.scope === "remote-peer" && host.hostName !== undefined) {
        const current = this.store.getSnapshot();
        this.store.set({
          ...current,
          remoteHost: {
            ...(host.hostId === undefined ? {} : { hostId: host.hostId }),
            hostName: host.hostName,
          },
          unavailable: undefined,
          error: current.error?.disconnected ? undefined : current.error,
        });
      }
      return;
    }
    if (message.type === "unavailable") {
      const unavailable = parseSidebarBrowserUnavailableMessage(message);
      if (!unavailable) return;
      this.pendingUnavailable = unavailable;
      const current = this.store.getSnapshot();
      const remoteHost =
        unavailable.hostName !== undefined
          ? {
              ...(unavailable.hostId === undefined ? {} : { hostId: unavailable.hostId }),
              hostName: unavailable.hostName,
            }
          : current.remoteHost;
      this.store.set({
        ...current,
        loading: false,
        error: undefined,
        remoteHost,
        unavailable: {
          reason: unavailable.reason,
          ...(unavailable.hostId === undefined ? {} : { hostId: unavailable.hostId }),
          ...(unavailable.hostName === undefined ? {} : { hostName: unavailable.hostName }),
          retriable: unavailable.retriable,
          autoRetrying: unavailable.retriable,
        },
      });
      return;
    }
    if (message.type === "transport") {
      const transport = parseSidebarBrowserTransport(message);
      if (transport) this.transport(transport);
      return;
    }
    if (message.type === "editable") {
      this.presentation.setEditables(message);
      return;
    }
    if (message.type === "select-popup") {
      const parsed = parseSidebarBrowserSelectPopup(message);
      if (parsed !== undefined) {
        const current = this.store.getSnapshot();
        if (parsed.popup !== null && current.agentControl?.mode === "agent_driving") {
          return;
        }
        const next = parsed.popup ?? undefined;
        if (current.selectPopup !== next) {
          this.store.set({ ...current, selectPopup: next });
        }
      }
      return;
    }
    if (message.type === "open") {
      const open = parseSidebarBrowserOpenMessage(message);
      if (open !== undefined) {
        if (open.attachOnly === true && open.tabKey !== undefined) {
          this.options.openRequested({
            url: open.url,
            tabKey: open.tabKey,
            ...(open.collabTab === undefined ? {} : { collabTab: open.collabTab }),
            attachOnly: true,
            ...(open.createdByAgent === undefined ? {} : { createdByAgent: open.createdByAgent }),
          });
        } else {
          this.options.openRequested(open.url);
        }
      }
      return;
    }
    if (message.type === "closed") {
      const closed = parseSidebarBrowserClosedMessage(message);
      if (closed !== undefined) {
        this.remoteClosed = true;
        this.disconnectStream();
        this.options.closeRequested?.();
      }
      return;
    }
    if (message.type === "control-state") {
      const control = parseSidebarBrowserControlState(message);
      if (control !== undefined) this.applyControlState(control);
      return;
    }
    if (message.type === "download") {
      const download = parseSidebarBrowserDownloadEvent(message);
      if (download !== undefined) this.applyDownloadEvent(download);
      return;
    }
    if (message.type === "annotate-state") {
      const parsed = parseSidebarBrowserAnnotateState(message);
      if (parsed !== undefined) {
        if (parsed.active) this.pendingAnnotate = false;
        this.setAnnotatingState(parsed.active);
      }
      return;
    }
    if (message.type === "annotated") {
      const parsed = parseSidebarBrowserAnnotated(message);
      if (parsed !== undefined) {
        this.options.onElementAnnotated?.(parsed.annotation);
      }
      return;
    }
    this.apply(message);
  }

  private applyDownloadEvent(event: SidebarBrowserDownloadEvent): void {
    if (event.state === "completed") {
      if (this.completedDownloadIds.has(event.downloadId)) return;
      this.completedDownloadIds.add(event.downloadId);
    }
    void dispatchSidebarBrowserDownloadEvent(
      {
        downloadId: event.downloadId,
        tabId: event.tabId,
        fileName: event.fileName,
        state: event.state,
        url: sidebarBrowserDownloadUrl(event.downloadId),
        ...(event.sizeBytes === undefined ? {} : { sizeBytes: event.sizeBytes }),
        ...(event.error === undefined ? {} : { error: event.error }),
      },
      {
        ...this.downloadDispatch,
        ...(this.onDownloadEvent === undefined ? {} : { onDownloadEvent: this.onDownloadEvent }),
        ...(this.onRemoteDownload === undefined ? {} : { onRemoteDownload: this.onRemoteDownload }),
      },
    ).catch(() => {
      // Delivery failures are surfaced by the active download manager/tray.
    });
  }

  private applyControlState(controlState: SidebarBrowserControlState): void {
    if (this.optimisticTakeoverBaseRevision !== undefined) {
      if (
        (controlState.mode === "agent_driving" || controlState.mode === "awaiting_user") &&
        controlState.revision <= this.optimisticTakeoverBaseRevision
      ) {
        return;
      }
      this.optimisticTakeoverBaseRevision = undefined;
    }
    if (controlState.collabTab) this.collabTab = true;
    const current = this.store.getSnapshot();
    const stopAnnotate = controlState.mode === "agent_driving";
    if (stopAnnotate) {
      this.pendingAnnotate = false;
      this.presentation.setAnnotating?.(false);
    }
    this.store.set({
      ...current,
      agentControl: controlState,
      collabTab: this.collabTab,
      ...(stopAnnotate ? { selectPopup: undefined, annotating: false } : {}),
    });
    this.collabStore?.reportLocalControlState(this.key, this.sessionId, controlState, {
      url: current.target?.url,
      title: current.target?.title,
    });
  }

  private apply(state: SidebarBrowserState): void {
    const wasAwaitingInitial = this.awaitingInitialState;
    this.awaitingInitialState = false;
    if (this.activeForward !== undefined) return;
    this.retryMs = 500;
    const isInitialSocketState = !this.receivedStateOnSocket;
    this.receivedStateOnSocket = true;
    const current = this.store.getSnapshot();
    // If the server swept the detached tab while unmounted, re-navigate to the preserved target
    // instead of leaving an empty page; live server tabs keep their observed state unchanged.
    if (
      wasAwaitingInitial &&
      state.url === undefined &&
      !state.loading &&
      state.error === undefined &&
      current.target !== undefined
    ) {
      this.store.set({
        ...current,
        address: "requested",
        loading: true,
        canGoBack: false,
        canGoForward: false,
        error: undefined,
        unavailable: undefined,
      });
      this.send({ type: "navigate", url: current.target.url });
      return;
    }
    const parsed = state.url === undefined ? undefined : parseBrowserAddress(state.url);
    const observedUrl = parsed?.ok ? parsed.target.url : undefined;
    if (this.advancePendingNavigation(state, observedUrl, isInitialSocketState)) {
      return;
    }
    const target = parsed?.ok
      ? { ...parsed.target, title: state.title || parsed.target.title }
      : current.target;
    const urlChanged =
      target?.url !== undefined &&
      current.target?.url !== undefined &&
      target.url !== current.target.url;
    const resetAnnotating = state.error !== undefined || state.loading || urlChanged;
    if (state.error !== undefined) this.pendingAnnotate = false;
    if (resetAnnotating && current.annotating) this.presentation.setAnnotating?.(false);
    this.store.set({
      ...current,
      target,
      address: parsed?.ok ? "observed" : current.address,
      loading: state.loading,
      canGoBack: state.canGoBack,
      canGoForward: state.canGoForward,
      error: state.error === undefined ? undefined : { code: undefined, description: state.error },
      sandboxEnabled: undefined,
      carrierKind: "stream",
      collabTab: this.collabTab,
      annotateSupported: true,
      ...(resetAnnotating ? { annotating: false } : {}),
      ...(current.remoteHost === undefined ? {} : { remoteHost: current.remoteHost }),
      unavailable: undefined,
    });
    if (parsed?.ok && target !== undefined) this.persist(target);
    this.flushPendingAnnotateIfReady();
  }

  /**
   * Advance the active stream navigation tracker against an incoming server `state`.
   * Returns `true` when the message is a stale pre-navigation snapshot that should be ignored.
   */
  private advancePendingNavigation(
    state: SidebarBrowserState,
    observedUrl: string | undefined,
    isInitialSocketState: boolean,
  ): boolean {
    const pending = this.pendingNavigation;
    if (pending === undefined) return false;
    if (state.error !== undefined) {
      this.pendingNavigation = undefined;
      return false;
    }
    if (isInitialSocketState && pending.awaitingInitialState) {
      pending.awaitingInitialState = false;
      pending.fromEmptyTab = observedUrl === undefined;
      return true;
    }
    if (state.loading) {
      pending.sawLoading = true;
      return false;
    }
    if (observedUrl === undefined) {
      return true;
    }
    const matchesRequestedUrl = normalizeComparableUrl(observedUrl) === pending.url;
    if (matchesRequestedUrl || pending.sawLoading || pending.fromEmptyTab) {
      this.pendingNavigation = undefined;
      return false;
    }
    return true;
  }

  private setAnnotatingState(active: boolean): void {
    this.presentation.setAnnotating?.(active);
    const current = this.store.getSnapshot();
    if (current.annotating === active) return;
    this.store.set({ ...current, annotating: active });
  }

  private canEnableAnnotateNow(current: BrowserFrameState): boolean {
    return (
      this.socket?.readyState === WebSocket.OPEN &&
      this.pendingNavigation === undefined &&
      current.address === "observed" &&
      !current.loading &&
      current.target !== undefined &&
      current.error === undefined
    );
  }

  private flushPendingAnnotateIfReady(): void {
    if (!this.pendingAnnotate || this.disposed || this.activeForward !== undefined) return;
    const current = this.store.getSnapshot();
    if (current.agentControl?.mode === "agent_driving") {
      this.pendingAnnotate = false;
      return;
    }
    if (this.canEnableAnnotateNow(current)) {
      this.pendingAnnotate = false;
      this.send({ type: "annotate", enabled: true });
    }
  }

  private clearSelectPopup(): void {
    const current = this.store.getSnapshot();
    if (current.selectPopup === undefined) return;
    this.store.set({ ...current, selectPopup: undefined });
  }

  private persist(target: BrowserTarget): void {
    if (target.url === this.checkpoint?.url && target.title === this.checkpoint.title) return;
    this.checkpoint = target;
    const createdByAgent =
      this.createdByAgent ?? this.collabStore?.getSnapshot().byKey.get(this.key)?.createdByAgent;
    if (createdByAgent !== undefined) this.createdByAgent = createdByAgent;
    this.options.persist(
      browserAddressCheckpoint(
        target,
        ++this.revision,
        this.collabTab || this.attachOnly
          ? {
              ...(this.collabTab ? { collabTab: true } : {}),
              ...(this.attachOnly ? { attachOnly: true } : {}),
              remoteTabKey: this.key,
              ...(createdByAgent === undefined ? {} : { createdByAgent }),
            }
          : undefined,
      ),
    );
  }
}
