/**
 * Unified workspace, URL, and Blob download manager for Tauri desktop shell,
 * iOS/Android native shells (`__codexhostMobileDownloads`), Web browsers, and iOS Safari/PWA.
 */
import type { SidebarBrowserRemoteDownloadLifecycleEvent } from "@codexhost/shared-contracts/sidebar-browser";
import { isRelayV2Active, isRelayV2NoSw } from "@deepseek-ai/dsh-client-store";
import {
  getMobileDownloadBridge,
  streamBlobToMobileBridge,
  type MobileDownloadBridge,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  SPEED_SAMPLE_MIN_MS,
  computeEtaSeconds,
  fileBaseName,
  formatBytes,
  formatSpeed,
  inferFileNameFromUrl,
  inferMimeType,
  mapHttpStatusToErrorCode,
  parseContentDispositionFilename,
  readResponseStreamWithProgress,
  readShortErrorText,
  streamResponseToMobileBridge,
  streamResponseToWritableHandle,
  updateEmaSpeed,
  workspaceDownloadKey,
  workspaceDownloadUrl,
  type DownloadErrorCode,
  type FileSystemFileHandleLike,
  type FileSystemWritableFileStreamLike,
} from "./workspace-download-stream.ts";
import {
  completeIosBlobTransfer,
  runIosPwaWorkspaceDownload,
  runIosSafariFetchDownload,
  type IosDownloadCallbacks,
} from "./workspace-download-ios.ts";

import {
  applyDesktopNativeEvent,
  buildFallbackDesktopDownloadItem,
  defaultIsIosBrowser,
  defaultIsIosStandalonePwa,
  defaultIsMobileBrowser,
  defaultMobileBrowserPlatform,
  getShellDownloadBridge,
  isActiveDownloadPhase,
  planSidebarBrowserDownloadEvent,
  recordSuppressedSidebarDownloadId,
  SIDEBAR_BROWSER_KEY_PREFIX,
  summarizeDownloadTray,
  type DownloadItem,
  type DownloadPhase,
  type DownloadTransport,
  type DownloadTraySummary,
  type DownloadTraySummaryKind,
  type IosReadyAction,
  type MobileDownloadDestination,
  type MobileDownloadPlatform,
  type NativeDownloadEvent,
  type SaveBlobParams,
  type ShellDownloadBridge,
  type StartDownloadParams,
  type StartUrlDownloadParams,
  type WorkspaceDownloadManagerOptions,
  type WorkspaceDownloadState,
} from "./workspace-download-model.ts";

export {
  MOBILE_DOWNLOAD_CHUNK_BYTES,
  getMobileDownloadBridge,
  type MobileDownloadBeginParams,
  type MobileDownloadBridge,
  type MobileDownloadFinishResult,
  type MobileDownloadWriteChunkParams,
} from "@deepseek-ai/dsh-client-ui-primitives";

export {
  computeEtaSeconds,
  fileBaseName,
  formatBytes,
  formatSpeed,
  inferFileNameFromUrl,
  inferMimeType,
  mapHttpStatusToErrorCode,
  parseContentDispositionFilename,
  updateEmaSpeed,
  workspaceDownloadKey,
  workspaceDownloadUrl,
  type DownloadErrorCode,
  type FileSystemFileHandleLike,
  type FileSystemWritableFileStreamLike,
};

export {
  getShellDownloadBridge,
  isActiveDownloadPhase,
  summarizeDownloadTray,
  type DownloadItem,
  type DownloadPhase,
  type DownloadTransport,
  type DownloadTraySummary,
  type DownloadTraySummaryKind,
  type IosReadyAction,
  type MobileDownloadDestination,
  type MobileDownloadPlatform,
  type NativeDownloadEvent,
  type SaveBlobParams,
  type ShellDownloadBridge,
  type StartDownloadParams,
  type StartUrlDownloadParams,
  type WorkspaceDownloadManagerOptions,
  type WorkspaceDownloadState,
};

export const DESKTOP_BROWSER_MEMORY_LIMIT_BYTES = 200 * 1024 * 1024;
export const MOBILE_BROWSER_MEMORY_LIMIT_BYTES = 50 * 1024 * 1024;
const OBJECT_URL_REVOKE_DELAY_MS = 60_000;
const HANDOFF_DEDUP_WINDOW_MS = 2_000;
const MAX_HISTORY_ITEMS = 20;

function defaultTriggerNativeDownload(url: string, fileName: string): void {
  if (typeof document === "undefined") return;
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function defaultSaveBlob(blob: Blob, fileName: string): void {
  if (typeof document === "undefined" || typeof URL === "undefined") return;
  const objectUrl = URL.createObjectURL(blob);
  defaultTriggerNativeDownload(objectUrl, fileName);
  setTimeout(() => {
    URL.revokeObjectURL(objectUrl);
  }, OBJECT_URL_REVOKE_DELAY_MS);
}

export class WorkspaceDownloadManager {
  private state: WorkspaceDownloadState;
  private readonly listeners = new Set<() => void>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly mobileAbortCallbacks = new Map<string, () => void>();
  private readonly readyObjectUrls = new Map<string, string>();
  private readonly suppressedSidebarDownloadIds = new Set<string>();
  private readonly desktopBridge: ShellDownloadBridge | undefined;
  private readonly mobileBridge: MobileDownloadBridge | undefined;
  private readonly unsubscribeDesktop: (() => void) | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly isIosPwa: () => boolean;
  private readonly isIosBrowserImpl: () => boolean;
  private readonly isMobileBrowser: () => boolean;
  private readonly mobileBrowserPlatformImpl: () => MobileDownloadPlatform | null;
  private readonly isRelayV2NoSwImpl: () => boolean;
  private readonly isRelayV2ActiveImpl: () => boolean;
  private readonly explicitMemoryLimitBytes: number | undefined;
  private readonly triggerNativeDownload: (url: string, fileName: string) => void;
  private readonly saveBlobImpl: (blob: Blob, fileName: string) => void;
  private readonly createObjectUrl: (blob: Blob) => string;
  private readonly revokeObjectUrl: (url: string) => void;
  private readonly showSaveFilePickerImpl:
    | ((options?: { readonly suggestedName?: string }) => Promise<FileSystemFileHandleLike>)
    | null
    | undefined;
  private readonly openWindow: (url: string, target: string) => Window | null;
  private readonly shareFileImpl: ((file: File) => Promise<void>) | undefined;
  private readonly canShareFileImpl: ((file: File) => boolean) | undefined;
  private nextId = 1;

  constructor(options: WorkspaceDownloadManagerOptions = {}) {
    this.desktopBridge =
      options.desktopBridge === null
        ? undefined
        : (options.desktopBridge ?? getShellDownloadBridge());
    this.mobileBridge =
      options.mobileBridge === null
        ? undefined
        : (options.mobileBridge ?? getMobileDownloadBridge());
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.now = options.now ?? (() => Date.now());
    this.isIosPwa = options.isIosPwa ?? defaultIsIosStandalonePwa;
    this.isIosBrowserImpl =
      options.isIosBrowser ?? (() => this.isIosPwa() || defaultIsIosBrowser());
    this.isMobileBrowser = options.isMobileBrowser ?? defaultIsMobileBrowser;
    this.mobileBrowserPlatformImpl =
      options.mobileBrowserPlatform ??
      (() => {
        if (this.mobileBridge !== undefined) return this.mobileBridge.platform;
        if (this.isIosPwa() || this.isIosBrowserImpl()) return "ios";
        const detected = defaultMobileBrowserPlatform();
        if (detected !== null) return detected;
        return this.isMobileBrowser() ? "android" : null;
      });
    this.isRelayV2NoSwImpl = options.isRelayV2NoSw ?? isRelayV2NoSw;
    this.isRelayV2ActiveImpl = options.isRelayV2Active ?? isRelayV2Active;
    this.explicitMemoryLimitBytes = options.memoryLimitBytes;
    this.triggerNativeDownload = options.triggerNativeDownload ?? defaultTriggerNativeDownload;
    this.saveBlobImpl = options.saveBlob ?? defaultSaveBlob;
    this.createObjectUrl = options.createObjectUrl ?? ((blob) => URL.createObjectURL(blob));
    this.revokeObjectUrl = options.revokeObjectUrl ?? ((url) => URL.revokeObjectURL(url));
    this.showSaveFilePickerImpl = options.showSaveFilePicker;
    this.openWindow =
      options.openWindow ??
      ((url, target) => (typeof window === "undefined" ? null : window.open(url, target)));
    this.shareFileImpl = options.shareFile;
    this.canShareFileImpl = options.canShareFile;

    const mobileShellPlatform = this.mobileBridge?.platform ?? null;
    const isMobileClient =
      mobileShellPlatform !== null ||
      this.isIosPwa() ||
      this.isIosBrowserImpl() ||
      this.isMobileBrowser();

    this.state = {
      items: [],
      collapsed: false,
      isDesktopShell: this.desktopBridge !== undefined,
      mobileShellPlatform,
      isMobileClient,
      highlightedId: null,
      highlightSeq: 0,
    };

    if (this.desktopBridge) {
      this.unsubscribeDesktop = this.desktopBridge.subscribe((event) => {
        this.handleNativeEvent(event);
      });
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): WorkspaceDownloadState => this.state;

  dispose(): void {
    this.unsubscribeDesktop?.();
    for (const controller of this.abortControllers.values()) controller.abort();
    this.abortControllers.clear();
    for (const abortMobile of this.mobileAbortCallbacks.values()) abortMobile();
    this.mobileAbortCallbacks.clear();
    for (const url of this.readyObjectUrls.values()) this.revokeObjectUrl(url);
    this.readyObjectUrls.clear();
    this.suppressedSidebarDownloadIds.clear();
    this.listeners.clear();
  }

  getLatestForFile(sessionId: string, filePath: string): DownloadItem | undefined {
    const key = workspaceDownloadKey(sessionId, filePath);
    return this.state.items.find((item) => item.key === key);
  }

  whenSettled(id: string): Promise<DownloadItem | undefined> {
    const current = this.state.items.find((entry) => entry.id === id);
    if (!current || !isActiveDownloadPhase(current.phase)) {
      return Promise.resolve(current);
    }
    return new Promise((resolve) => {
      const unsubscribe = this.subscribe(() => {
        const next = this.state.items.find((entry) => entry.id === id);
        if (!next || !isActiveDownloadPhase(next.phase)) {
          unsubscribe();
          resolve(next);
        }
      });
    });
  }

  start(params: StartDownloadParams): string {
    const key = workspaceDownloadKey(params.sessionId, params.filePath);
    // An explicit Save As is a new user action even when the preview already
    // started the same file. Reusing that item would skip the save picker.
    const existing = params.saveAs ? undefined : this.findDedupItem(key);
    if (existing) {
      this.focusItem(existing.id);
      return existing.id;
    }

    const id = `dl-${this.now()}-${this.nextId++}`;
    const fileName = params.fileName?.trim() || fileBaseName(params.filePath);
    const isRemote =
      params.sessionId.startsWith("web-remote:") || params.sessionId.startsWith("remote-control:");
    const knownSize =
      typeof params.sizeBytes === "number" &&
      Number.isFinite(params.sizeBytes) &&
      params.sizeBytes >= 0
        ? params.sizeBytes
        : null;
    const url = workspaceDownloadUrl(params.sessionId, params.filePath);
    const savePicker = params.saveAs ? this.resolveSaveFilePicker() : undefined;

    if (this.desktopBridge && !savePicker) {
      this.insertItem(
        this.createBaseItem({
          id,
          key,
          sessionId: params.sessionId,
          filePath: params.filePath,
          saveAs: params.saveAs,
          fileName,
          isRemote,
          transport: "desktop",
          totalBytes: knownSize,
        }),
      );
      void this.startDesktopDownload(id, params.sessionId, params.filePath, fileName);
      return id;
    }

    if (this.mobileBridge && !savePicker) {
      this.insertItem(
        this.createBaseItem({
          id,
          key,
          sessionId: params.sessionId,
          filePath: params.filePath,
          saveAs: params.saveAs,
          sourceUrl: url,
          fileName,
          isRemote,
          transport: "mobile-shell",
          mobilePlatform: this.mobileBridge.platform,
          totalBytes: knownSize,
        }),
      );
      void this.startMobileBridgeUrlDownload(id, url, fileName, undefined, knownSize);
      return id;
    }

    if (this.isIosPwa()) {
      this.insertItem(
        this.createBaseItem({
          id,
          key,
          sessionId: params.sessionId,
          filePath: params.filePath,
          saveAs: params.saveAs,
          fileName,
          isRemote,
          transport: "ios-pwa",
          mobilePlatform: "ios",
          totalBytes: knownSize,
        }),
      );
      void runIosPwaWorkspaceDownload(this.iosCallbacks(), {
        id,
        sessionId: params.sessionId,
        filePath: params.filePath,
        initialFileName: fileName,
        knownSize,
        memoryLimitBytes: MOBILE_BROWSER_MEMORY_LIMIT_BYTES,
      });
      return id;
    }

    const noSw = this.isRelayV2NoSwImpl();
    if (!savePicker && this.isIosBrowserImpl()) {
      return this.startIosSafariUrlDownload({
        id,
        key,
        sessionId: params.sessionId,
        filePath: params.filePath,
        url,
        fileName,
        isRemote,
        knownSize,
        gestureMayHaveExpired: false,
      });
    }

    const memoryLimit = this.memoryLimitBytes();
    const browserMobilePlatform = this.detectBrowserMobilePlatform();
    if (savePicker || (knownSize !== null && knownSize > memoryLimit)) {
      if (savePicker || noSw) {
        const picker = savePicker ?? this.resolveSaveFilePicker();
        if (picker !== undefined) {
          this.insertItem(
            this.createBaseItem({
              id,
              key,
              sessionId: params.sessionId,
              filePath: params.filePath,
              saveAs: params.saveAs,
              fileName,
              isRemote,
              transport: "browser",
              mobilePlatform: browserMobilePlatform,
              totalBytes: knownSize,
            }),
          );
          const pickerPromise = picker({ suggestedName: fileName });
          void this.startPickerStreamDownload(
            id,
            url,
            fileName,
            knownSize,
            savePicker ? undefined : memoryLimit,
            pickerPromise,
          );
          return id;
        }
        this.insertItem({
          ...this.createBaseItem({
            id,
            key,
            sessionId: params.sessionId,
            filePath: params.filePath,
            saveAs: params.saveAs,
            fileName,
            isRemote,
            transport: "browser",
            mobilePlatform: browserMobilePlatform,
            totalBytes: knownSize,
          }),
          phase: "failed",
          errorCode: "too_large",
          errorDetail: formatBytes(memoryLimit),
          finishedAt: this.now(),
        });
        return id;
      }
      this.triggerNativeDownload(url, fileName);
      this.insertItem({
        ...this.createBaseItem({
          id,
          key,
          sessionId: params.sessionId,
          filePath: params.filePath,
          saveAs: params.saveAs,
          fileName,
          isRemote,
          transport: "browser-native",
          mobilePlatform: browserMobilePlatform,
          totalBytes: knownSize,
        }),
        phase: "handed_off",
        finishedAt: this.now(),
      });
      return id;
    }

    this.insertItem(
      this.createBaseItem({
        id,
        key,
        sessionId: params.sessionId,
        filePath: params.filePath,
        saveAs: params.saveAs,
        fileName,
        isRemote,
        transport: "browser",
        mobilePlatform: browserMobilePlatform,
        totalBytes: knownSize,
      }),
    );
    void this.startBrowserDownload(id, url, fileName, memoryLimit);
    return id;
  }

  /** Start a tracked download for any same-origin or tunnel URL (group attachments, avatars, etc.). */
  startUrlDownload(params: StartUrlDownloadParams): string {
    const key = params.key ?? `url:${params.url}`;
    const existing = this.findDedupItem(key);
    if (existing) {
      this.focusItem(existing.id);
      return existing.id;
    }
    const id = `dl-${this.now()}-${this.nextId++}`;
    return this.launchUrlDownloadForId(id, key, params);
  }

  /** Sync a host-side sidebar browser download (`started` -> `completed` / `failed`) onto one tray item. */
  handleSidebarBrowserDownloadEvent(
    event: SidebarBrowserRemoteDownloadLifecycleEvent,
  ): string | undefined {
    const key = `${SIDEBAR_BROWSER_KEY_PREFIX}${event.downloadId}`;
    const existing = this.state.items.find((entry) => entry.key === key);
    if (event.state !== "started" && this.suppressedSidebarDownloadIds.has(event.downloadId)) {
      return existing?.id;
    }
    const action = planSidebarBrowserDownloadEvent({
      event,
      existing,
      nextId: () => `dl-${this.now()}-${this.nextId++}`,
      transport: this.mobileBridge ? "mobile-shell" : this.isIosPwa() ? "ios-pwa" : "browser",
      mobilePlatform: this.mobileBridge?.platform ?? this.detectBrowserMobilePlatform(),
      now: this.now(),
    });
    if (action.kind === "focus") {
      this.focusItem(action.id);
      return action.id;
    }
    if (action.kind === "noop") return action.id;
    if (action.kind === "insert") {
      this.insertItem(action.item);
      return action.item.id;
    }
    if (action.kind === "launch")
      return this.launchUrlDownloadForId(action.id, action.key, action.params);
    this.updateItem(action.id, (current) => ({
      ...current,
      fileName: action.fileName,
      sourceUrl: undefined,
      phase: "failed",
      speedBytesPerSec: null,
      etaSeconds: null,
      errorCode: "native",
      errorDetail: action.error,
      finishedAt: this.now(),
    }));
    return action.id;
  }

  private launchUrlDownloadForId(id: string, key: string, params: StartUrlDownloadParams): string {
    const fileName = params.fileName?.trim() || inferFileNameFromUrl(params.url);
    const isRemote = params.isRemote === true;
    const knownSize =
      typeof params.sizeBytes === "number" &&
      Number.isFinite(params.sizeBytes) &&
      params.sizeBytes >= 0
        ? params.sizeBytes
        : null;

    if (this.mobileBridge) {
      this.insertItem(
        this.createBaseItem({
          id,
          key,
          sessionId: "",
          filePath: fileName,
          sourceUrl: params.url,
          mimeType: params.mimeType,
          fileName,
          isRemote,
          transport: "mobile-shell",
          mobilePlatform: this.mobileBridge.platform,
          totalBytes: knownSize,
        }),
      );
      void this.startMobileBridgeUrlDownload(id, params.url, fileName, params.mimeType, knownSize);
      return id;
    }

    if (this.isIosPwa() || this.isIosBrowserImpl()) {
      return this.startIosSafariUrlDownload({
        id,
        key,
        sessionId: "",
        filePath: fileName,
        url: params.url,
        fileName,
        mimeType: params.mimeType,
        isRemote,
        knownSize,
        transport: this.isIosPwa() ? "ios-pwa" : undefined,
        gestureMayHaveExpired: params.gestureMayHaveExpired === true || this.isIosPwa(),
      });
    }

    const memoryLimit = this.memoryLimitBytes();
    const noSw = this.isRelayV2NoSwImpl();
    const browserMobilePlatform = this.detectBrowserMobilePlatform();
    if (knownSize !== null && knownSize > memoryLimit) {
      if (noSw) {
        this.insertItem({
          ...this.createBaseItem({
            id,
            key,
            sessionId: "",
            filePath: fileName,
            sourceUrl: params.url,
            mimeType: params.mimeType,
            fileName,
            isRemote,
            transport: "browser",
            mobilePlatform: browserMobilePlatform,
            totalBytes: knownSize,
          }),
          phase: "failed",
          errorCode: "too_large",
          errorDetail: formatBytes(memoryLimit),
          finishedAt: this.now(),
        });
        return id;
      }
      this.triggerNativeDownload(params.url, fileName);
      this.insertItem({
        ...this.createBaseItem({
          id,
          key,
          sessionId: "",
          filePath: fileName,
          sourceUrl: params.url,
          mimeType: params.mimeType,
          fileName,
          isRemote,
          transport: "browser-native",
          mobilePlatform: browserMobilePlatform,
          totalBytes: knownSize,
        }),
        phase: "handed_off",
        finishedAt: this.now(),
      });
      return id;
    }

    this.insertItem(
      this.createBaseItem({
        id,
        key,
        sessionId: "",
        filePath: fileName,
        sourceUrl: params.url,
        mimeType: params.mimeType,
        fileName,
        isRemote,
        transport: "browser",
        mobilePlatform: browserMobilePlatform,
        totalBytes: knownSize,
      }),
    );
    void this.startBrowserDownload(id, params.url, fileName, memoryLimit, params.mimeType);
    return id;
  }

  /** Save an in-memory Blob (Mermaid PNG, annotated image, screenshot, etc.) via unified transport + tray. */
  async saveBlob(params: SaveBlobParams): Promise<string> {
    const id = `dl-${this.now()}-${this.nextId++}`;
    const fileName = params.fileName.trim() || "download";
    const mimeType = params.mimeType || params.blob.type || inferMimeType(fileName);
    const totalBytes = params.blob.size;
    const key = `blob:${id}`;

    if (this.mobileBridge) {
      const bridge = this.mobileBridge;
      const controller = new AbortController();
      this.abortControllers.set(id, controller);
      this.insertItem({
        ...this.createBaseItem({
          id,
          key,
          sessionId: "",
          filePath: fileName,
          mimeType,
          fileName,
          isRemote: false,
          transport: "mobile-shell",
          mobilePlatform: bridge.platform,
          totalBytes,
        }),
        phase: "downloading",
      });

      let lastSampleTime = this.now();
      let lastSampleBytes = 0;
      let emaSpeed: number | null = null;
      let aborted = false;
      this.mobileAbortCallbacks.set(id, () => {
        aborted = true;
      });

      try {
        const result = await streamBlobToMobileBridge(bridge, id, params.blob, {
          fileName,
          mimeType,
          signal: controller.signal,
          onProgress: (writtenBytes) => {
            if (controller.signal.aborted) return;
            const nowMs = this.now();
            const deltaMs = nowMs - lastSampleTime;
            if (deltaMs >= SPEED_SAMPLE_MIN_MS) {
              const instant = ((writtenBytes - lastSampleBytes) * 1000) / deltaMs;
              emaSpeed = updateEmaSpeed(emaSpeed, instant);
              lastSampleTime = nowMs;
              lastSampleBytes = writtenBytes;
            }
            this.updateItem(id, (current) => ({
              ...current,
              phase: "downloading",
              downloadedBytes: writtenBytes,
              totalBytes,
              speedBytesPerSec: emaSpeed,
              etaSeconds: computeEtaSeconds(writtenBytes, totalBytes, emaSpeed),
            }));
          },
        });
        if (controller.signal.aborted || aborted) return id;
        const destination: MobileDownloadDestination =
          result?.destination ?? (bridge.platform === "ios" ? "share_sheet" : "downloads");
        const canOpen =
          result?.canOpen ?? (destination === "share_sheet" || Boolean(result?.savedPath));
        this.updateItem(id, (current) => ({
          ...current,
          phase: "completed",
          downloadedBytes: totalBytes,
          totalBytes,
          speedBytesPerSec: null,
          etaSeconds: null,
          savedPath: result?.savedPath,
          destination,
          canOpen,
          finishedAt: this.now(),
        }));
        return id;
      } catch (error) {
        if (controller.signal.aborted || aborted) {
          this.markCancelled(id, fileName);
          return id;
        }
        const detail = error instanceof Error ? error.message : String(error);
        this.markFailed(id, "native", undefined, detail);
        throw error;
      } finally {
        if (this.abortControllers.get(id) === controller) this.abortControllers.delete(id);
        this.mobileAbortCallbacks.delete(id);
      }
    }

    if (this.isIosPwa() || this.isIosBrowserImpl()) {
      this.insertItem({
        ...this.createBaseItem({
          id,
          key,
          sessionId: "",
          filePath: fileName,
          mimeType,
          fileName,
          isRemote: false,
          transport: this.isIosPwa() ? "ios-pwa" : "browser",
          mobilePlatform: "ios",
          totalBytes,
        }),
        phase: "downloading",
        downloadedBytes: totalBytes,
      });
      await completeIosBlobTransfer(this.iosCallbacks(), {
        id,
        blob: params.blob,
        fileName,
        downloadedBytes: totalBytes,
        totalBytes,
      });
      return id;
    }

    const browserMobilePlatform = this.detectBrowserMobilePlatform();
    this.insertItem({
      ...this.createBaseItem({
        id,
        key,
        sessionId: "",
        filePath: fileName,
        mimeType,
        fileName,
        isRemote: false,
        transport: "browser",
        mobilePlatform: browserMobilePlatform,
        totalBytes,
      }),
      phase: "downloading",
      downloadedBytes: totalBytes,
    });

    try {
      this.saveBlobImpl(params.blob, fileName);
      this.updateItem(id, (current) => ({
        ...current,
        phase: "completed",
        downloadedBytes: totalBytes,
        totalBytes,
        speedBytesPerSec: null,
        etaSeconds: null,
        finishedAt: this.now(),
      }));
      return id;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.markFailed(id, "unknown", undefined, detail);
      throw error;
    }
  }

  focusItem(id: string): void {
    const seq = this.state.highlightSeq + 1;
    let found = false;
    const nextItems = this.state.items.map((item) => {
      if (item.id !== id) return item;
      found = true;
      return { ...item, highlightSeq: seq };
    });
    if (!found) return;
    this.setState({
      ...this.state,
      collapsed: false,
      highlightedId: id,
      highlightSeq: seq,
      items: nextItems,
    });
  }

  cancel(id: string): void {
    const item = this.state.items.find((entry) => entry.id === id);
    if (!item || !isActiveDownloadPhase(item.phase)) return;
    if (item.transport === "desktop" && this.desktopBridge) {
      const bridge = this.desktopBridge;
      void bridge
        .cancel(id)
        .then((accepted) => {
          if (!accepted) return;
          this.updateItem(id, (current) => {
            if (!isActiveDownloadPhase(current.phase)) return current;
            return {
              ...current,
              phase: "cancelled",
              speedBytesPerSec: null,
              etaSeconds: null,
              finishedAt: this.now(),
            };
          });
        })
        .catch(() => {
          this.updateItem(id, (current) => {
            if (!isActiveDownloadPhase(current.phase)) return current;
            return {
              ...current,
              phase: "cancelled",
              speedBytesPerSec: null,
              etaSeconds: null,
              finishedAt: this.now(),
            };
          });
        });
      return;
    }
    recordSuppressedSidebarDownloadId(this.suppressedSidebarDownloadIds, item.key);
    const controller = this.abortControllers.get(id);
    if (controller) {
      this.abortControllers.delete(id);
      controller.abort();
    }
    const abortMobile = this.mobileAbortCallbacks.get(id);
    if (abortMobile) {
      this.mobileAbortCallbacks.delete(id);
      abortMobile();
    }
    this.updateItem(id, (current) => ({
      ...current,
      phase: "cancelled",
      speedBytesPerSec: null,
      etaSeconds: null,
      finishedAt: this.now(),
    }));
  }

  retry(id: string): string | undefined {
    const item = this.state.items.find((entry) => entry.id === id);
    if (!item) return undefined;
    if (item.sessionId && item.filePath) {
      this.dismiss(id);
      return this.start({
        sessionId: item.sessionId,
        filePath: item.filePath,
        fileName: item.fileName,
        ...(item.saveAs ? { saveAs: true } : {}),
        ...(item.totalBytes !== null ? { sizeBytes: item.totalBytes } : {}),
      });
    }
    if (item.sourceUrl) {
      this.dismiss(id);
      return this.startUrlDownload({
        url: item.sourceUrl,
        fileName: item.fileName,
        ...(item.mimeType !== undefined ? { mimeType: item.mimeType } : {}),
        ...(item.totalBytes !== null ? { sizeBytes: item.totalBytes } : {}),
        isRemote: item.isRemote,
      });
    }
    return undefined;
  }

  async reveal(id: string): Promise<boolean> {
    if (!this.desktopBridge) return false;
    const item = this.state.items.find((entry) => entry.id === id);
    if (!item || !item.canReveal) return false;
    try {
      await this.desktopBridge.reveal(id);
      return true;
    } catch {
      return false;
    }
  }

  async open(id: string): Promise<boolean> {
    if (!this.mobileBridge) return false;
    const item = this.state.items.find((entry) => entry.id === id);
    if (!item || item.transport !== "mobile-shell" || !item.canOpen) return false;
    try {
      await this.mobileBridge.open({ id });
      return true;
    } catch {
      return false;
    }
  }

  async triggerIosReadyAction(id: string): Promise<boolean> {
    const item = this.state.items.find((entry) => entry.id === id);
    if (!item?.iosReady) return false;
    if (item.iosReady.kind === "open" || item.iosReady.kind === "download") {
      const heldUrl = this.readyObjectUrls.get(id);
      if (heldUrl !== undefined) {
        this.readyObjectUrls.delete(id);
        setTimeout(() => this.revokeObjectUrl(heldUrl), OBJECT_URL_REVOKE_DELAY_MS);
      }
      this.updateItem(id, (current) => ({
        ...current,
        phase: "completed",
        iosReady: undefined,
        finishedAt: this.now(),
      }));
      return true;
    }
    const { file } = item.iosReady;
    try {
      await this.invokeShare(file);
      this.updateItem(id, (current) => ({
        ...current,
        phase: "completed",
        destination: "share_sheet",
        iosReady: undefined,
        finishedAt: this.now(),
      }));
      return true;
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") {
        return false;
      }
      this.updateItem(id, (current) => ({
        ...current,
        phase: "failed",
        iosReady: undefined,
        errorCode: "unknown",
        finishedAt: this.now(),
      }));
      return false;
    }
  }

  dismiss(id: string): void {
    const item = this.state.items.find((entry) => entry.id === id);
    if (item && isActiveDownloadPhase(item.phase))
      recordSuppressedSidebarDownloadId(this.suppressedSidebarDownloadIds, item.key);
    const controller = this.abortControllers.get(id);
    if (controller) {
      this.abortControllers.delete(id);
      controller.abort();
    }
    const abortMobile = this.mobileAbortCallbacks.get(id);
    if (abortMobile) {
      this.mobileAbortCallbacks.delete(id);
      abortMobile();
    }
    const heldUrl = this.readyObjectUrls.get(id);
    if (heldUrl !== undefined) {
      this.readyObjectUrls.delete(id);
      this.revokeObjectUrl(heldUrl);
    }
    const nextItems = this.state.items.filter((entry) => entry.id !== id);
    if (nextItems.length === this.state.items.length) return;
    this.setState({
      ...this.state,
      items: nextItems,
      collapsed: nextItems.length === 0 ? false : this.state.collapsed,
      highlightedId: this.state.highlightedId === id ? null : this.state.highlightedId,
    });
  }

  clearFinished(): void {
    const nextItems = this.state.items.filter(
      (entry) =>
        isActiveDownloadPhase(entry.phase) ||
        entry.phase === "failed" ||
        entry.phase === "ready_action",
    );
    if (nextItems.length === this.state.items.length) return;
    this.setState({
      ...this.state,
      items: nextItems,
      collapsed: nextItems.length === 0 ? false : this.state.collapsed,
    });
  }

  setCollapsed(collapsed: boolean): void {
    if (this.state.collapsed === collapsed) return;
    this.setState({ ...this.state, collapsed });
  }

  toggleCollapsed(): void {
    this.setCollapsed(!this.state.collapsed);
  }

  private iosCallbacks(): IosDownloadCallbacks {
    return {
      fetchImpl: this.fetchImpl,
      now: this.now,
      isRelayV2Active: this.isRelayV2ActiveImpl,
      isRelayV2NoSw: this.isRelayV2NoSwImpl,
      openWindow: this.openWindow,
      saveBlobImpl: this.saveBlobImpl,
      createObjectUrl: this.createObjectUrl,
      trackReadyObjectUrl: (id, url) => {
        this.readyObjectUrls.set(id, url);
      },
      supportsShare: () => this.supportsShare(),
      pickShareableFile: (blob, name) => this.pickShareableFile(blob, name),
      invokeShare: (file) => this.invokeShare(file),
      registerController: (id, controller) => {
        this.abortControllers.set(id, controller);
      },
      releaseController: (id, controller) => {
        if (this.abortControllers.get(id) === controller) this.abortControllers.delete(id);
      },
      updateItem: (id, updater) => this.updateItem(id, updater),
      markCancelled: (id, fileName) => this.markCancelled(id, fileName),
      markFailed: (id, code, status, detail) => this.markFailed(id, code, status, detail),
    };
  }

  private findDedupItem(key: string): DownloadItem | undefined {
    const nowMs = this.now();
    const matches = this.state.items.filter(
      (item) =>
        item.key === key &&
        (isActiveDownloadPhase(item.phase) ||
          (item.phase === "handed_off" &&
            item.finishedAt !== undefined &&
            nowMs - item.finishedAt < HANDOFF_DEDUP_WINDOW_MS)),
    );
    return matches.find((item) => isActiveDownloadPhase(item.phase)) ?? matches[0];
  }

  private createBaseItem(params: {
    readonly id: string;
    readonly key: string;
    readonly sessionId: string;
    readonly filePath: string;
    readonly saveAs?: boolean;
    readonly sourceUrl?: string;
    readonly mimeType?: string;
    readonly fileName: string;
    readonly isRemote: boolean;
    readonly transport: DownloadTransport;
    readonly mobilePlatform?: MobileDownloadPlatform;
    readonly totalBytes: number | null;
  }): DownloadItem {
    return {
      id: params.id,
      key: params.key,
      sessionId: params.sessionId,
      filePath: params.filePath,
      ...(params.saveAs === true ? { saveAs: true } : {}),
      ...(params.sourceUrl !== undefined ? { sourceUrl: params.sourceUrl } : {}),
      ...(params.mimeType !== undefined ? { mimeType: params.mimeType } : {}),
      fileName: params.fileName,
      isRemote: params.isRemote,
      transport: params.transport,
      ...(params.mobilePlatform !== undefined ? { mobilePlatform: params.mobilePlatform } : {}),
      phase: "connecting",
      downloadedBytes: 0,
      totalBytes: params.totalBytes,
      speedBytesPerSec: null,
      etaSeconds: null,
      canReveal: false,
      startedAt: this.now(),
      highlightSeq: 0,
    };
  }

  private detectBrowserMobilePlatform(): MobileDownloadPlatform | undefined {
    return this.mobileBrowserPlatformImpl() ?? undefined;
  }

  private memoryLimitBytes(): number {
    if (this.explicitMemoryLimitBytes !== undefined) return this.explicitMemoryLimitBytes;
    return this.isMobileBrowser() || this.isIosBrowserImpl()
      ? MOBILE_BROWSER_MEMORY_LIMIT_BYTES
      : DESKTOP_BROWSER_MEMORY_LIMIT_BYTES;
  }

  private async startMobileBridgeUrlDownload(
    id: string,
    url: string,
    initialFileName: string,
    explicitMimeType: string | undefined,
    knownSize: number | null,
  ): Promise<void> {
    const bridge = this.mobileBridge;
    if (!bridge) return;
    const controller = new AbortController();
    this.abortControllers.set(id, controller);

    try {
      const response = await this.fetchImpl(url, {
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!response.ok) {
        const detail = await readShortErrorText(response);
        if (controller.signal.aborted) return;
        this.markFailed(id, mapHttpStatusToErrorCode(response.status), response.status, detail);
        return;
      }

      const fileName =
        parseContentDispositionFilename(response.headers.get("content-disposition")) ??
        initialFileName;
      const rawLength = response.headers.get("content-length");
      const parsedLength = rawLength !== null && rawLength !== "" ? Number(rawLength) : Number.NaN;
      const totalBytes =
        Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : knownSize;
      const rawContentType = response.headers.get("content-type")?.split(";")[0]?.trim();
      const mimeType =
        (rawContentType && rawContentType.length > 0 ? rawContentType : undefined) ??
        explicitMimeType ??
        inferMimeType(fileName);

      this.updateItem(id, (current) => ({
        ...current,
        fileName,
        phase: "downloading",
        totalBytes,
      }));

      const outcome = await streamResponseToMobileBridge({
        bridge,
        id,
        response,
        fileName,
        mimeType,
        totalBytes,
        controller,
        now: this.now,
        registerAbort: (abortFn) => {
          this.mobileAbortCallbacks.set(id, abortFn);
        },
        onProgress: ({ downloadedBytes, speedBytesPerSec, etaSeconds }) => {
          this.updateItem(id, (current) => ({
            ...current,
            fileName,
            phase: "downloading",
            downloadedBytes,
            totalBytes,
            speedBytesPerSec,
            etaSeconds,
          }));
        },
      });

      if (outcome.kind === "aborted") return;
      if (outcome.kind === "error") {
        this.markFailed(id, outcome.errorCode, undefined, outcome.detail);
        return;
      }

      const { downloadedBytes, finishResult } = outcome;
      const destination: MobileDownloadDestination =
        finishResult?.destination ?? (bridge.platform === "ios" ? "share_sheet" : "downloads");
      const canOpen =
        finishResult?.canOpen ??
        (destination === "share_sheet" || Boolean(finishResult?.savedPath));
      this.updateItem(id, (current) => ({
        ...current,
        fileName,
        phase: "completed",
        downloadedBytes,
        totalBytes: totalBytes ?? downloadedBytes,
        speedBytesPerSec: null,
        etaSeconds: null,
        savedPath: finishResult?.savedPath,
        destination,
        canOpen,
        finishedAt: this.now(),
      }));
    } catch (error) {
      if (controller.signal.aborted) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.markFailed(id, "network", undefined, detail);
    } finally {
      if (this.abortControllers.get(id) === controller) this.abortControllers.delete(id);
      this.mobileAbortCallbacks.delete(id);
    }
  }

  private startIosSafariUrlDownload(params: {
    readonly id: string;
    readonly key: string;
    readonly sessionId: string;
    readonly filePath: string;
    readonly url: string;
    readonly fileName: string;
    readonly mimeType?: string;
    readonly isRemote: boolean;
    readonly knownSize: number | null;
    readonly transport?: DownloadTransport;
    readonly gestureMayHaveExpired: boolean;
  }): string {
    const noSw = this.isRelayV2NoSwImpl();
    const relayActive = this.isRelayV2ActiveImpl();
    const memoryLimit = this.memoryLimitBytes();

    if (!params.gestureMayHaveExpired && !noSw && !relayActive && params.transport !== "ios-pwa") {
      this.triggerNativeDownload(params.url, params.fileName);
      this.insertItem({
        ...this.createBaseItem({
          id: params.id,
          key: params.key,
          sessionId: params.sessionId,
          filePath: params.filePath,
          sourceUrl: params.url,
          mimeType: params.mimeType,
          fileName: params.fileName,
          isRemote: params.isRemote,
          transport: "browser-native",
          mobilePlatform: "ios",
          totalBytes: params.knownSize,
        }),
        phase: "handed_off",
        finishedAt: this.now(),
      });
      return params.id;
    }

    if (params.knownSize !== null && params.knownSize > memoryLimit) {
      if (noSw || relayActive) {
        this.insertItem({
          ...this.createBaseItem({
            id: params.id,
            key: params.key,
            sessionId: params.sessionId,
            filePath: params.filePath,
            sourceUrl: params.url,
            mimeType: params.mimeType,
            fileName: params.fileName,
            isRemote: params.isRemote,
            transport: params.transport ?? "browser",
            mobilePlatform: "ios",
            totalBytes: params.knownSize,
          }),
          phase: "failed",
          errorCode: "too_large",
          errorDetail: formatBytes(memoryLimit),
          finishedAt: this.now(),
        });
        return params.id;
      }
      this.insertItem({
        ...this.createBaseItem({
          id: params.id,
          key: params.key,
          sessionId: params.sessionId,
          filePath: params.filePath,
          sourceUrl: params.url,
          mimeType: params.mimeType,
          fileName: params.fileName,
          isRemote: params.isRemote,
          transport: params.transport ?? "browser",
          mobilePlatform: "ios",
          totalBytes: params.knownSize,
        }),
        phase: "ready_action",
        iosReady: { kind: "open", url: params.url, name: params.fileName },
      });
      return params.id;
    }

    this.insertItem(
      this.createBaseItem({
        id: params.id,
        key: params.key,
        sessionId: params.sessionId,
        filePath: params.filePath,
        sourceUrl: params.url,
        mimeType: params.mimeType,
        fileName: params.fileName,
        isRemote: params.isRemote,
        transport: params.transport ?? "browser",
        mobilePlatform: "ios",
        totalBytes: params.knownSize,
      }),
    );
    void runIosSafariFetchDownload(this.iosCallbacks(), {
      id: params.id,
      url: params.url,
      initialFileName: params.fileName,
      memoryLimit,
      explicitMimeType: params.mimeType,
    });
    return params.id;
  }

  private async startDesktopDownload(
    id: string,
    sessionId: string,
    filePath: string,
    fileName: string,
  ): Promise<void> {
    if (!this.desktopBridge) return;
    try {
      await this.desktopBridge.start({
        id,
        sessionId,
        path: filePath,
        suggestedName: fileName,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.updateItem(id, (current) => {
        if (!isActiveDownloadPhase(current.phase)) return current;
        return {
          ...current,
          phase: "failed",
          speedBytesPerSec: null,
          etaSeconds: null,
          errorCode: "native",
          errorDetail: detail,
          finishedAt: this.now(),
        };
      });
    }
  }

  private handleNativeEvent(event: NativeDownloadEvent): void {
    if (!event || typeof event.id !== "string" || event.id.length === 0) return;
    const existing = this.state.items.find((entry) => entry.id === event.id);
    if (!existing) {
      const fallback = buildFallbackDesktopDownloadItem(event, this.now());
      if (fallback !== null) this.insertItem(fallback);
      return;
    }
    this.updateItem(event.id, (current) => applyDesktopNativeEvent(current, event, this.now()));
  }

  private async startBrowserDownload(
    id: string,
    url: string,
    initialFileName: string,
    memoryLimit: number,
    explicitMimeType?: string,
  ): Promise<void> {
    const controller = new AbortController();
    this.abortControllers.set(id, controller);

    try {
      const response = await this.fetchImpl(url, {
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!response.ok) {
        const detail = await readShortErrorText(response);
        if (controller.signal.aborted) return;
        this.markFailed(id, mapHttpStatusToErrorCode(response.status), response.status, detail);
        return;
      }

      const fileName =
        parseContentDispositionFilename(response.headers.get("content-disposition")) ??
        initialFileName;
      const rawLength = response.headers.get("content-length");
      const parsedLength = rawLength !== null && rawLength !== "" ? Number(rawLength) : Number.NaN;
      const totalBytes = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : null;

      if (totalBytes !== null && totalBytes > memoryLimit) {
        if (this.isRelayV2NoSwImpl()) {
          const picker = this.resolveSaveFilePicker();
          if (picker !== undefined) {
            let handle: FileSystemFileHandleLike;
            try {
              handle = await picker({ suggestedName: fileName });
            } catch (pickerError) {
              controller.abort();
              if (pickerError instanceof DOMException && pickerError.name === "AbortError") {
                this.markCancelled(id, fileName);
                return;
              }
              this.markFailed(id, "too_large", undefined, formatBytes(memoryLimit));
              return;
            }
            if (controller.signal.aborted) return;
            await this.streamToFileHandle(id, response, fileName, totalBytes, handle, controller);
            return;
          }
          controller.abort();
          this.markFailed(id, "too_large", undefined, formatBytes(memoryLimit));
          return;
        }
        controller.abort();
        this.abortControllers.delete(id);
        this.triggerNativeDownload(url, fileName);
        this.updateItem(id, (current) => ({
          ...current,
          fileName,
          transport: "browser-native",
          phase: "handed_off",
          totalBytes,
          speedBytesPerSec: null,
          etaSeconds: null,
          finishedAt: this.now(),
        }));
        return;
      }

      const streamed = await readResponseStreamWithProgress({
        response,
        totalBytes,
        memoryLimit,
        controller,
        now: this.now,
        onStart: () => {
          this.updateItem(id, (current) => ({
            ...current,
            fileName,
            phase: "downloading",
            totalBytes,
          }));
        },
        onProgress: ({ downloadedBytes, speedBytesPerSec, etaSeconds }) => {
          this.updateItem(id, (current) => ({
            ...current,
            fileName,
            phase: "downloading",
            downloadedBytes,
            totalBytes,
            speedBytesPerSec,
            etaSeconds,
          }));
        },
      });
      if (!streamed) return;
      if (streamed.kind === "exceeded") {
        if (this.isRelayV2NoSwImpl()) {
          this.markFailed(id, "too_large", undefined, formatBytes(memoryLimit));
          return;
        }
        this.triggerNativeDownload(url, fileName);
        this.updateItem(id, (current) => ({
          ...current,
          fileName,
          transport: "browser-native",
          phase: "handed_off",
          speedBytesPerSec: null,
          etaSeconds: null,
          finishedAt: this.now(),
        }));
        return;
      }

      const blob = new Blob(streamed.chunks, {
        type:
          response.headers.get("content-type") || explicitMimeType || "application/octet-stream",
      });
      try {
        this.saveBlobImpl(blob, fileName);
      } catch (saveError) {
        const detail = saveError instanceof Error ? saveError.message : String(saveError);
        this.markFailed(id, "unknown", undefined, detail);
        return;
      }
      this.updateItem(id, (current) => ({
        ...current,
        fileName,
        phase: "completed",
        downloadedBytes: streamed.bytes,
        totalBytes: totalBytes ?? streamed.bytes,
        speedBytesPerSec: null,
        etaSeconds: null,
        finishedAt: this.now(),
      }));
    } catch (error) {
      if (controller.signal.aborted) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.markFailed(id, "network", undefined, detail);
    } finally {
      if (this.abortControllers.get(id) === controller) this.abortControllers.delete(id);
    }
  }

  private resolveSaveFilePicker():
    | ((options?: { readonly suggestedName?: string }) => Promise<FileSystemFileHandleLike>)
    | undefined {
    if (this.showSaveFilePickerImpl === null) return undefined;
    if (typeof this.showSaveFilePickerImpl === "function") return this.showSaveFilePickerImpl;
    if (typeof window === "undefined") return undefined;
    const candidate = (
      window as Window & {
        showSaveFilePicker?: (options?: {
          readonly suggestedName?: string;
        }) => Promise<FileSystemFileHandleLike>;
      }
    ).showSaveFilePicker;
    return typeof candidate === "function" ? candidate.bind(window) : undefined;
  }

  private async startPickerStreamDownload(
    id: string,
    url: string,
    initialFileName: string,
    knownSize: number | null,
    memoryLimit: number | undefined,
    pickerPromise: Promise<FileSystemFileHandleLike>,
  ): Promise<void> {
    const controller = new AbortController();
    this.abortControllers.set(id, controller);

    try {
      let handle: FileSystemFileHandleLike;
      try {
        handle = await pickerPromise;
      } catch (pickerError) {
        if (controller.signal.aborted) return;
        if (pickerError instanceof DOMException && pickerError.name === "AbortError") {
          this.markCancelled(id, initialFileName);
          return;
        }
        if (memoryLimit === undefined) this.markFailed(id, "native");
        else this.markFailed(id, "too_large", undefined, formatBytes(memoryLimit));
        return;
      }
      if (controller.signal.aborted) return;

      const response = await this.fetchImpl(url, {
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (controller.signal.aborted) return;
      if (!response.ok) {
        const detail = await readShortErrorText(response);
        if (controller.signal.aborted) return;
        this.markFailed(id, mapHttpStatusToErrorCode(response.status), response.status, detail);
        return;
      }
      const fileName =
        parseContentDispositionFilename(response.headers.get("content-disposition")) ??
        initialFileName;
      const rawLength = response.headers.get("content-length");
      const parsedLength = rawLength !== null && rawLength !== "" ? Number(rawLength) : Number.NaN;
      const totalBytes =
        Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : knownSize;

      await this.streamToFileHandle(id, response, fileName, totalBytes, handle, controller);
    } catch (error) {
      if (controller.signal.aborted) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.markFailed(id, "network", undefined, detail);
    } finally {
      if (this.abortControllers.get(id) === controller) this.abortControllers.delete(id);
    }
  }

  private async streamToFileHandle(
    id: string,
    response: Response,
    fileName: string,
    totalBytes: number | null,
    handle: FileSystemFileHandleLike,
    controller: AbortController,
  ): Promise<void> {
    const result = await streamResponseToWritableHandle({
      response,
      totalBytes,
      handle,
      controller,
      now: this.now,
      onStart: () => {
        this.updateItem(id, (current) => ({
          ...current,
          fileName,
          phase: "downloading",
          totalBytes,
        }));
      },
      onProgress: ({ downloadedBytes, speedBytesPerSec, etaSeconds }) => {
        this.updateItem(id, (current) => ({
          ...current,
          fileName,
          phase: "downloading",
          downloadedBytes,
          totalBytes,
          speedBytesPerSec,
          etaSeconds,
        }));
      },
    });
    if (!result.completed) return;
    this.updateItem(id, (current) => ({
      ...current,
      fileName,
      phase: "completed",
      downloadedBytes: result.downloadedBytes,
      totalBytes: totalBytes ?? result.downloadedBytes,
      speedBytesPerSec: null,
      etaSeconds: null,
      finishedAt: this.now(),
    }));
  }

  private supportsShare(): boolean {
    if (this.shareFileImpl && this.canShareFileImpl) return true;
    return (
      typeof navigator !== "undefined" &&
      typeof navigator.share === "function" &&
      typeof navigator.canShare === "function"
    );
  }

  private canShare(file: File): boolean {
    if (this.canShareFileImpl) return this.canShareFileImpl(file);
    try {
      return typeof navigator !== "undefined" && navigator.canShare?.({ files: [file] }) === true;
    } catch {
      return false;
    }
  }

  private invokeShare(file: File): Promise<void> {
    if (this.shareFileImpl) return this.shareFileImpl(file);
    return navigator.share({ files: [file] });
  }

  private pickShareableFile(blob: Blob, name: string): File | null {
    if (!this.supportsShare()) return null;
    const preferredType = inferMimeType(name);
    const preferred = new File([blob], name, { type: preferredType });
    if (this.canShare(preferred)) return preferred;
    if (preferredType !== "application/octet-stream") {
      const generic = new File([blob], name, { type: "application/octet-stream" });
      if (this.canShare(generic)) return generic;
    }
    return null;
  }

  private markCancelled(id: string, fileName?: string): void {
    this.updateItem(id, (current) => ({
      ...current,
      ...(fileName !== undefined ? { fileName } : {}),
      phase: "cancelled",
      speedBytesPerSec: null,
      etaSeconds: null,
      finishedAt: this.now(),
    }));
  }

  private markFailed(
    id: string,
    errorCode: DownloadErrorCode,
    httpStatus?: number,
    errorDetail?: string,
  ): void {
    this.updateItem(id, (current) => ({
      ...current,
      phase: "failed",
      speedBytesPerSec: null,
      etaSeconds: null,
      errorCode,
      httpStatus,
      errorDetail,
      finishedAt: this.now(),
    }));
  }

  private insertItem(item: DownloadItem): void {
    const exists = this.state.items.some((entry) => entry.id === item.id);
    const combined = exists
      ? this.state.items.map((entry) => (entry.id === item.id ? item : entry))
      : [item, ...this.state.items];
    const nextItems: DownloadItem[] = [];
    let terminalCount = 0;
    for (const entry of combined) {
      if (isActiveDownloadPhase(entry.phase) || entry.phase === "ready_action") {
        nextItems.push(entry);
      } else if (terminalCount < MAX_HISTORY_ITEMS) {
        nextItems.push(entry);
        terminalCount += 1;
      }
    }
    this.setState({
      ...this.state,
      collapsed: false,
      items: nextItems,
    });
  }

  private updateItem(id: string, updater: (item: DownloadItem) => DownloadItem): void {
    let changed = false;
    const nextItems = this.state.items.map((entry) => {
      if (entry.id !== id) return entry;
      const updated = updater(entry);
      if (updated !== entry) changed = true;
      return updated;
    });
    if (!changed) return;
    this.setState({ ...this.state, items: nextItems });
  }

  private setState(next: WorkspaceDownloadState): void {
    this.state = next;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}
