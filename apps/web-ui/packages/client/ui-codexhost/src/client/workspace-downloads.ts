/** Unified workspace file download manager for Tauri desktop shell, Web browsers, and iOS PWA. */
import { isRelayV2Active, isRelayV2NoSw } from "@deepseek-ai/dsh-client-store";

export const DESKTOP_BROWSER_MEMORY_LIMIT_BYTES = 200 * 1024 * 1024;
export const MOBILE_BROWSER_MEMORY_LIMIT_BYTES = 50 * 1024 * 1024;
const SPEED_SAMPLE_MIN_MS = 180;
const SPEED_EMA_ALPHA = 0.3;
const OBJECT_URL_REVOKE_DELAY_MS = 60_000;
const HANDOFF_DEDUP_WINDOW_MS = 2_000;
const MAX_HISTORY_ITEMS = 20;

const EXTENSION_MIME: Readonly<Record<string, string>> = {
  aac: "audio/aac",
  avif: "image/avif",
  bmp: "image/bmp",
  css: "text/css",
  csv: "text/csv",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  flac: "audio/flac",
  gif: "image/gif",
  gz: "application/gzip",
  htm: "text/html",
  html: "text/html",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  js: "text/javascript",
  json: "application/json",
  log: "text/plain",
  m4a: "audio/mp4",
  md: "text/markdown",
  mjs: "text/javascript",
  mov: "video/quicktime",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  ogg: "audio/ogg",
  opus: "audio/ogg",
  pdf: "application/pdf",
  png: "image/png",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  py: "text/plain",
  sh: "text/plain",
  svg: "image/svg+xml",
  tar: "application/x-tar",
  ts: "text/plain",
  tsx: "text/plain",
  txt: "text/plain",
  wav: "audio/wav",
  webm: "video/webm",
  webp: "image/webp",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xml: "application/xml",
  yaml: "text/plain",
  yml: "text/plain",
  zip: "application/zip",
};

export interface NativeDownloadEvent {
  readonly id: string;
  readonly phase: "connecting" | "downloading" | "completed" | "failed" | "cancelled";
  readonly fileName?: string;
  readonly downloadedBytes?: number;
  readonly totalBytes?: number | null;
  readonly speedBytesPerSec?: number | null;
  readonly savedPath?: string;
  readonly error?: string;
  readonly httpStatus?: number;
}

export interface ShellDownloadBridge {
  start(params: {
    readonly id: string;
    readonly sessionId: string;
    readonly path: string;
    readonly suggestedName?: string;
  }): Promise<void>;
  cancel(id: string): Promise<boolean>;
  reveal(id: string): Promise<void>;
  subscribe(listener: (event: NativeDownloadEvent) => void): () => void;
}

type DownloadBridgeWindow = Window & {
  __codexhostDownloads?: Partial<ShellDownloadBridge>;
};

export function getShellDownloadBridge(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): ShellDownloadBridge | undefined {
  const candidate = (targetWindow as DownloadBridgeWindow | undefined)?.__codexhostDownloads;
  if (
    candidate === undefined ||
    typeof candidate.start !== "function" ||
    typeof candidate.cancel !== "function" ||
    typeof candidate.reveal !== "function" ||
    typeof candidate.subscribe !== "function"
  ) {
    return undefined;
  }
  return candidate as ShellDownloadBridge;
}

export type DownloadPhase =
  | "connecting"
  | "downloading"
  | "completed"
  | "handed_off"
  | "ready_action"
  | "failed"
  | "cancelled";

export type DownloadTransport = "desktop" | "browser" | "browser-native" | "ios-pwa";

export type DownloadErrorCode =
  | "auth"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "upgrade_required"
  | "remote_unavailable"
  | "too_large"
  | "http_error"
  | "network"
  | "native"
  | "unknown";

export interface FileSystemWritableFileStreamLike {
  write(data: Uint8Array<ArrayBuffer> | Blob): Promise<void>;
  close(): Promise<void>;
  abort?(reason?: unknown): Promise<void>;
}

export interface FileSystemFileHandleLike {
  createWritable(): Promise<FileSystemWritableFileStreamLike>;
}

export type IosReadyAction =
  | { readonly kind: "share"; readonly file: File; readonly name: string }
  | { readonly kind: "open"; readonly url: string; readonly name: string };

export interface DownloadItem {
  readonly id: string;
  readonly key: string;
  readonly sessionId: string;
  readonly filePath: string;
  readonly fileName: string;
  readonly isRemote: boolean;
  readonly transport: DownloadTransport;
  readonly phase: DownloadPhase;
  readonly downloadedBytes: number;
  readonly totalBytes: number | null;
  readonly speedBytesPerSec: number | null;
  readonly etaSeconds: number | null;
  readonly savedPath?: string;
  readonly canReveal: boolean;
  readonly errorCode?: DownloadErrorCode;
  readonly errorDetail?: string;
  readonly httpStatus?: number;
  readonly iosReady?: IosReadyAction;
  readonly startedAt: number;
  readonly finishedAt?: number;
  readonly highlightSeq: number;
}

export interface WorkspaceDownloadState {
  readonly items: readonly DownloadItem[];
  readonly collapsed: boolean;
  readonly isDesktopShell: boolean;
  readonly highlightedId: string | null;
  readonly highlightSeq: number;
}

export interface StartDownloadParams {
  readonly saveAs?: boolean;
  readonly sessionId: string;
  readonly filePath: string;
  readonly fileName?: string;
  readonly sizeBytes?: number;
}

export interface WorkspaceDownloadManagerOptions {
  readonly desktopBridge?: ShellDownloadBridge | null;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly isIosPwa?: () => boolean;
  readonly isMobileBrowser?: () => boolean;
  readonly isRelayV2NoSw?: () => boolean;
  readonly isRelayV2Active?: () => boolean;
  readonly memoryLimitBytes?: number;
  readonly triggerNativeDownload?: (url: string, fileName: string) => void;
  readonly saveBlob?: (blob: Blob, fileName: string) => void;
  readonly showSaveFilePicker?:
    ((options?: { readonly suggestedName?: string }) => Promise<FileSystemFileHandleLike>) | null;
  readonly openWindow?: (url: string, target: string) => Window | null;
  readonly shareFile?: (file: File) => Promise<void>;
  readonly canShareFile?: (file: File) => boolean;
}

export function workspaceDownloadKey(sessionId: string, filePath: string): string {
  return `${sessionId}\0${filePath}`;
}

export function workspaceDownloadUrl(sessionId: string, filePath: string): string {
  const query = new URLSearchParams({ sessionId, path: filePath });
  return `/api/workspace-file/download?${query}`;
}

export function fileBaseName(filePath: string): string {
  const trimmed = filePath.replace(/[\\/]+$/u, "");
  const parts = trimmed.split(/[\\/]/u);
  return parts[parts.length - 1] || "download";
}

export function inferMimeType(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "application/octet-stream";
  const ext = name.slice(dot + 1).toLowerCase();
  return EXTENSION_MIME[ext] ?? "application/octet-stream";
}

/** Smooth instantaneous throughput using an exponential moving average. */
export function updateEmaSpeed(
  previous: number | null,
  instant: number,
  alpha = SPEED_EMA_ALPHA,
): number {
  if (!Number.isFinite(instant) || instant < 0) return previous ?? 0;
  if (previous === null || !Number.isFinite(previous) || previous <= 0) return instant;
  return previous * (1 - alpha) + instant * alpha;
}

export function computeEtaSeconds(
  downloadedBytes: number,
  totalBytes: number | null,
  speedBytesPerSec: number | null,
): number | null {
  if (
    totalBytes === null ||
    totalBytes <= 0 ||
    downloadedBytes >= totalBytes ||
    speedBytesPerSec === null ||
    !Number.isFinite(speedBytesPerSec) ||
    speedBytesPerSec <= 0
  ) {
    return null;
  }
  return Math.max(1, Math.ceil((totalBytes - downloadedBytes) / speedBytesPerSec));
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(bytes >= 100 * 1024 ? 0 : 1)} KB`;
  return `${Math.round(bytes)} B`;
}

export function formatSpeed(bytesPerSec: number): string {
  if (!Number.isFinite(bytesPerSec) || bytesPerSec <= 0) return "0 KB/s";
  if (bytesPerSec >= 1024 * 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024 * 1024)).toFixed(2)} GB/s`;
  }
  if (bytesPerSec >= 1024 * 1024) {
    return `${(bytesPerSec / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  if (bytesPerSec >= 1024) {
    return `${(bytesPerSec / 1024).toFixed(bytesPerSec >= 100 * 1024 ? 0 : 1)} KB/s`;
  }
  return `${Math.round(bytesPerSec)} B/s`;
}

export function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const starMatch = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/u.exec(header);
  if (starMatch?.[1]) {
    try {
      const decoded = decodeURIComponent(starMatch[1].trim().replace(/^"(.*)"$/u, "$1"));
      const base = sanitizeDisplayFileName(decoded);
      if (base) return base;
    } catch {
      // Fall through to plain filename parameter.
    }
  }
  const plainMatch = /filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/iu.exec(header);
  const raw = plainMatch?.[1] ?? plainMatch?.[2];
  if (raw) {
    const base = sanitizeDisplayFileName(raw);
    if (base) return base;
  }
  return null;
}

function sanitizeDisplayFileName(raw: string): string | null {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]/gu, "").trim();
  if (!cleaned) return null;
  const parts = cleaned.split(/[\\/]/u);
  const base = parts[parts.length - 1]?.trim();
  if (!base || base === "." || base === "..") return null;
  return base;
}

export function mapHttpStatusToErrorCode(status: number): DownloadErrorCode {
  if (status === 401) return "auth";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 429) return "rate_limited";
  if (status === 501) return "upgrade_required";
  if (status === 502 || status === 503 || status === 504) return "remote_unavailable";
  return "http_error";
}

export function isActiveDownloadPhase(phase: DownloadPhase): boolean {
  return phase === "connecting" || phase === "downloading";
}

export type DownloadTraySummaryKind =
  "active" | "failed" | "ready_action" | "completed" | "cancelled";

export interface DownloadTraySummary {
  readonly kind: DownloadTraySummaryKind;
  readonly activeCount: number;
  readonly failedCount: number;
  readonly readyCount: number;
  readonly completedCount: number;
  readonly cancelledCount: number;
  readonly totalSpeedBytesPerSec: number;
}

export function summarizeDownloadTray(items: readonly DownloadItem[]): DownloadTraySummary {
  let activeCount = 0;
  let failedCount = 0;
  let readyCount = 0;
  let completedCount = 0;
  let cancelledCount = 0;
  let totalSpeedBytesPerSec = 0;

  for (const item of items) {
    if (isActiveDownloadPhase(item.phase)) {
      activeCount += 1;
      if (item.speedBytesPerSec !== null && item.speedBytesPerSec > 0) {
        totalSpeedBytesPerSec += item.speedBytesPerSec;
      }
    } else if (item.phase === "failed") {
      failedCount += 1;
    } else if (item.phase === "ready_action") {
      readyCount += 1;
    } else if (item.phase === "completed" || item.phase === "handed_off") {
      completedCount += 1;
    } else if (item.phase === "cancelled") {
      cancelledCount += 1;
    }
  }

  const kind: DownloadTraySummaryKind =
    activeCount > 0
      ? "active"
      : failedCount > 0
        ? "failed"
        : readyCount > 0
          ? "ready_action"
          : completedCount > 0
            ? "completed"
            : "cancelled";

  return {
    kind,
    activeCount,
    failedCount,
    readyCount,
    completedCount,
    cancelledCount,
    totalSpeedBytesPerSec,
  };
}

function defaultIsIosStandalonePwa(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  const ios =
    /iPad|iPhone|iPod/u.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (!ios) return false;
  return (
    window.matchMedia?.("(display-mode: standalone)").matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

function defaultIsMobileBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Android|iPhone|iPad|iPod|Mobile/iu.test(navigator.userAgent);
}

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

async function readShortErrorText(response: Response): Promise<string | undefined> {
  try {
    const text = (await response.text()).trim();
    if (!text) return undefined;
    return text.length > 180 ? `${text.slice(0, 180)}…` : text;
  } catch {
    return undefined;
  }
}

export class WorkspaceDownloadManager {
  private state: WorkspaceDownloadState;
  private readonly listeners = new Set<() => void>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly desktopBridge: ShellDownloadBridge | undefined;
  private readonly unsubscribeDesktop: (() => void) | undefined;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly isIosPwa: () => boolean;
  private readonly isMobileBrowser: () => boolean;
  private readonly isRelayV2NoSwImpl: () => boolean;
  private readonly isRelayV2ActiveImpl: () => boolean;
  private readonly explicitMemoryLimitBytes: number | undefined;
  private readonly triggerNativeDownload: (url: string, fileName: string) => void;
  private readonly saveBlob: (blob: Blob, fileName: string) => void;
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
    this.fetchImpl = options.fetchImpl ?? ((...args) => fetch(...args));
    this.now = options.now ?? (() => Date.now());
    this.isIosPwa = options.isIosPwa ?? defaultIsIosStandalonePwa;
    this.isMobileBrowser = options.isMobileBrowser ?? defaultIsMobileBrowser;
    this.isRelayV2NoSwImpl = options.isRelayV2NoSw ?? isRelayV2NoSw;
    this.isRelayV2ActiveImpl = options.isRelayV2Active ?? isRelayV2Active;
    this.explicitMemoryLimitBytes = options.memoryLimitBytes;
    this.triggerNativeDownload = options.triggerNativeDownload ?? defaultTriggerNativeDownload;
    this.saveBlob = options.saveBlob ?? defaultSaveBlob;
    this.showSaveFilePickerImpl = options.showSaveFilePicker;
    this.openWindow =
      options.openWindow ??
      ((url, target) => (typeof window === "undefined" ? null : window.open(url, target)));
    this.shareFileImpl = options.shareFile;
    this.canShareFileImpl = options.canShareFile;

    this.state = {
      items: [],
      collapsed: false,
      isDesktopShell: this.desktopBridge !== undefined,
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
    for (const controller of this.abortControllers.values()) {
      controller.abort();
    }
    this.abortControllers.clear();
    this.listeners.clear();
  }

  getLatestForFile(sessionId: string, filePath: string): DownloadItem | undefined {
    const key = workspaceDownloadKey(sessionId, filePath);
    return this.state.items.find((item) => item.key === key);
  }

  start(params: StartDownloadParams): string {
    const key = workspaceDownloadKey(params.sessionId, params.filePath);
    const nowMs = this.now();
    const existingActive = this.state.items.find(
      (item) =>
        item.key === key &&
        (isActiveDownloadPhase(item.phase) ||
          (item.phase === "handed_off" &&
            item.finishedAt !== undefined &&
            nowMs - item.finishedAt < HANDOFF_DEDUP_WINDOW_MS)),
    );
    if (existingActive) {
      this.focusItem(existingActive.id);
      return existingActive.id;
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

    const savePicker = params.saveAs ? this.resolveSaveFilePicker() : undefined;
    if (this.desktopBridge && !savePicker) {
      this.insertItem({
        id,
        key,
        sessionId: params.sessionId,
        filePath: params.filePath,
        fileName,
        isRemote,
        transport: "desktop",
        phase: "connecting",
        downloadedBytes: 0,
        totalBytes: knownSize,
        speedBytesPerSec: null,
        etaSeconds: null,
        canReveal: false,
        startedAt: this.now(),
        highlightSeq: 0,
      });
      void this.startDesktopDownload(id, params.sessionId, params.filePath, fileName);
      return id;
    }

    if (this.isIosPwa()) {
      this.insertItem({
        id,
        key,
        sessionId: params.sessionId,
        filePath: params.filePath,
        fileName,
        isRemote,
        transport: "ios-pwa",
        phase: "connecting",
        downloadedBytes: 0,
        totalBytes: knownSize,
        speedBytesPerSec: null,
        etaSeconds: null,
        canReveal: false,
        startedAt: this.now(),
        highlightSeq: 0,
      });
      void this.startIosPwaDownload(id, params.sessionId, params.filePath, fileName, knownSize);
      return id;
    }

    const memoryLimit = this.memoryLimitBytes();
    const noSw = this.isRelayV2NoSwImpl();
    if (savePicker || (knownSize !== null && knownSize > memoryLimit)) {
      if (savePicker || noSw) {
        const picker = savePicker ?? this.resolveSaveFilePicker();
        if (picker !== undefined) {
          this.insertItem({
            id,
            key,
            sessionId: params.sessionId,
            filePath: params.filePath,
            fileName,
            isRemote,
            transport: "browser",
            phase: "connecting",
            downloadedBytes: 0,
            totalBytes: knownSize,
            speedBytesPerSec: null,
            etaSeconds: null,
            canReveal: false,
            startedAt: this.now(),
            highlightSeq: 0,
          });
          // Invoke picker synchronously inside user click activation before any async fetch.
          const pickerPromise = picker({ suggestedName: fileName });
          void this.startPickerStreamDownload(
            id,
            params.sessionId,
            params.filePath,
            fileName,
            knownSize,
            savePicker ? undefined : memoryLimit,
            pickerPromise,
          );
          return id;
        }
        this.insertItem({
          id,
          key,
          sessionId: params.sessionId,
          filePath: params.filePath,
          fileName,
          isRemote,
          transport: "browser",
          phase: "failed",
          downloadedBytes: 0,
          totalBytes: knownSize,
          speedBytesPerSec: null,
          etaSeconds: null,
          canReveal: false,
          errorCode: "too_large",
          errorDetail: formatBytes(memoryLimit),
          startedAt: this.now(),
          finishedAt: this.now(),
          highlightSeq: 0,
        });
        return id;
      }
      const url = workspaceDownloadUrl(params.sessionId, params.filePath);
      this.triggerNativeDownload(url, fileName);
      this.insertItem({
        id,
        key,
        sessionId: params.sessionId,
        filePath: params.filePath,
        fileName,
        isRemote,
        transport: "browser-native",
        phase: "handed_off",
        downloadedBytes: 0,
        totalBytes: knownSize,
        speedBytesPerSec: null,
        etaSeconds: null,
        canReveal: false,
        startedAt: this.now(),
        finishedAt: this.now(),
        highlightSeq: 0,
      });
      return id;
    }

    this.insertItem({
      id,
      key,
      sessionId: params.sessionId,
      filePath: params.filePath,
      fileName,
      isRemote,
      transport: "browser",
      phase: "connecting",
      downloadedBytes: 0,
      totalBytes: knownSize,
      speedBytesPerSec: null,
      etaSeconds: null,
      canReveal: false,
      startedAt: this.now(),
      highlightSeq: 0,
    });
    void this.startBrowserDownload(id, params.sessionId, params.filePath, fileName, memoryLimit);
    return id;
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
    const controller = this.abortControllers.get(id);
    if (controller) {
      this.abortControllers.delete(id);
      controller.abort();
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
    if (!item || !item.sessionId || !item.filePath) return undefined;
    this.dismiss(id);
    return this.start({
      sessionId: item.sessionId,
      filePath: item.filePath,
      fileName: item.fileName,
      ...(item.totalBytes !== null ? { sizeBytes: item.totalBytes } : {}),
    });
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

  async triggerIosReadyAction(id: string): Promise<boolean> {
    const item = this.state.items.find((entry) => entry.id === id);
    if (!item?.iosReady) return false;
    if (item.iosReady.kind === "open") {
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
        iosReady: undefined,
        finishedAt: this.now(),
      }));
      return true;
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") {
        // User dismissed the iOS share sheet; keep `ready_action` so they can retry saving.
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
    const controller = this.abortControllers.get(id);
    if (controller) {
      this.abortControllers.delete(id);
      controller.abort();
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

  private memoryLimitBytes(): number {
    if (this.explicitMemoryLimitBytes !== undefined) return this.explicitMemoryLimitBytes;
    return this.isMobileBrowser()
      ? MOBILE_BROWSER_MEMORY_LIMIT_BYTES
      : DESKTOP_BROWSER_MEMORY_LIMIT_BYTES;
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
      // Fallback downloads initiated by WKWebView/WebView2 `on_download` (e.g. blob exports).
      if (event.phase !== "completed" && event.phase !== "failed") return;
      const name = event.fileName?.trim() || "download";
      this.insertItem({
        id: event.id,
        key: `native:${event.id}`,
        sessionId: "",
        filePath: event.savedPath ?? name,
        fileName: name,
        isRemote: false,
        transport: "desktop",
        phase: event.phase,
        downloadedBytes: event.downloadedBytes ?? 0,
        totalBytes: event.totalBytes ?? null,
        speedBytesPerSec: null,
        etaSeconds: null,
        savedPath: event.savedPath,
        canReveal: event.phase === "completed" && Boolean(event.savedPath),
        ...(event.phase === "failed"
          ? {
              errorCode:
                typeof event.httpStatus === "number"
                  ? mapHttpStatusToErrorCode(event.httpStatus)
                  : "native",
              errorDetail: event.error,
              httpStatus: event.httpStatus,
            }
          : {}),
        startedAt: this.now(),
        finishedAt: this.now(),
        highlightSeq: 0,
      });
      return;
    }

    this.updateItem(event.id, (current) => {
      if (current.phase === "completed" && event.phase !== "completed") {
        return current;
      }
      if (current.phase === "cancelled" && event.phase !== "cancelled") {
        // If native already committed the file to disk before cancellation took effect, honor `completed`.
        if (!(current.transport === "desktop" && event.phase === "completed")) {
          return current;
        }
      }
      const downloadedBytes =
        typeof event.downloadedBytes === "number" && Number.isFinite(event.downloadedBytes)
          ? event.downloadedBytes
          : current.downloadedBytes;
      const totalBytes =
        event.totalBytes === null
          ? null
          : typeof event.totalBytes === "number" && Number.isFinite(event.totalBytes)
            ? event.totalBytes
            : current.totalBytes;
      const fileName = event.fileName?.trim() || current.fileName;

      if (event.phase === "completed") {
        const finalBytes =
          totalBytes !== null && downloadedBytes === 0 ? totalBytes : downloadedBytes;
        return {
          ...current,
          fileName,
          phase: "completed",
          downloadedBytes: finalBytes,
          totalBytes: totalBytes ?? (finalBytes > 0 ? finalBytes : null),
          speedBytesPerSec: null,
          etaSeconds: null,
          savedPath: event.savedPath ?? current.savedPath,
          canReveal: Boolean(event.savedPath ?? current.savedPath),
          finishedAt: this.now(),
        };
      }
      if (event.phase === "cancelled") {
        return {
          ...current,
          fileName,
          phase: "cancelled",
          speedBytesPerSec: null,
          etaSeconds: null,
          finishedAt: this.now(),
        };
      }
      if (event.phase === "failed") {
        return {
          ...current,
          fileName,
          phase: "failed",
          speedBytesPerSec: null,
          etaSeconds: null,
          httpStatus: event.httpStatus,
          errorCode:
            typeof event.httpStatus === "number"
              ? mapHttpStatusToErrorCode(event.httpStatus)
              : "native",
          errorDetail: event.error,
          finishedAt: this.now(),
        };
      }

      const rawSpeed =
        typeof event.speedBytesPerSec === "number" && Number.isFinite(event.speedBytesPerSec)
          ? event.speedBytesPerSec
          : null;
      const speedBytesPerSec =
        rawSpeed !== null
          ? updateEmaSpeed(current.speedBytesPerSec, rawSpeed)
          : current.speedBytesPerSec;
      return {
        ...current,
        fileName,
        phase: event.phase,
        downloadedBytes,
        totalBytes,
        speedBytesPerSec,
        etaSeconds: computeEtaSeconds(downloadedBytes, totalBytes, speedBytesPerSec),
      };
    });
  }

  private async startBrowserDownload(
    id: string,
    sessionId: string,
    filePath: string,
    initialFileName: string,
    memoryLimit: number,
  ): Promise<void> {
    const controller = new AbortController();
    this.abortControllers.set(id, controller);
    const url = workspaceDownloadUrl(sessionId, filePath);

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
            await this.streamResponseToFileHandle(
              id,
              response,
              fileName,
              totalBytes,
              handle,
              controller,
            );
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

      const streamed = await this.readStreamWithProgress(
        id,
        response,
        fileName,
        totalBytes,
        memoryLimit,
        controller,
      );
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
        type: response.headers.get("content-type") || "application/octet-stream",
      });
      this.saveBlob(blob, fileName);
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
      if (this.abortControllers.get(id) === controller) {
        this.abortControllers.delete(id);
      }
    }
  }

  private async readStreamWithProgress(
    id: string,
    response: Response,
    fileName: string,
    totalBytes: number | null,
    memoryLimit: number,
    controller: AbortController,
  ): Promise<
    | { readonly kind: "ok"; readonly chunks: Uint8Array<ArrayBuffer>[]; readonly bytes: number }
    | { readonly kind: "exceeded" }
    | null
  > {
    this.updateItem(id, (current) => ({
      ...current,
      fileName,
      phase: "downloading",
      totalBytes,
    }));

    if (!response.body || typeof response.body.getReader !== "function") {
      const buffer = await response.arrayBuffer();
      if (controller.signal.aborted) return null;
      if (buffer.byteLength > memoryLimit) {
        return { kind: "exceeded" };
      }
      return {
        kind: "ok",
        chunks: [new Uint8Array(buffer)],
        bytes: buffer.byteLength,
      };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let downloadedBytes = 0;
    let lastSampleTime = this.now();
    let lastSampleBytes = 0;
    let emaSpeed: number | null = null;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (controller.signal.aborted) {
          void reader.cancel().catch(() => undefined);
          return null;
        }
        if (done) break;
        if (value && value.byteLength > 0) {
          downloadedBytes += value.byteLength;
          if (downloadedBytes > memoryLimit) {
            controller.abort();
            void reader.cancel().catch(() => undefined);
            return { kind: "exceeded" };
          }
          // Copy into a standalone ArrayBuffer-backed Uint8Array so BlobPart stays strictly typed.
          const copy = new Uint8Array(new ArrayBuffer(value.byteLength));
          copy.set(value);
          chunks.push(copy);

          const nowMs = this.now();
          const deltaMs = nowMs - lastSampleTime;
          if (deltaMs >= SPEED_SAMPLE_MIN_MS) {
            const deltaBytes = downloadedBytes - lastSampleBytes;
            const instant = (deltaBytes * 1000) / deltaMs;
            emaSpeed = updateEmaSpeed(emaSpeed, instant);
            lastSampleTime = nowMs;
            lastSampleBytes = downloadedBytes;
            this.updateItem(id, (current) => ({
              ...current,
              fileName,
              phase: "downloading",
              downloadedBytes,
              totalBytes,
              speedBytesPerSec: emaSpeed,
              etaSeconds: computeEtaSeconds(downloadedBytes, totalBytes, emaSpeed),
            }));
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
    return { kind: "ok", chunks, bytes: downloadedBytes };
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
    sessionId: string,
    filePath: string,
    initialFileName: string,
    knownSize: number | null,
    memoryLimit: number | undefined,
    pickerPromise: Promise<FileSystemFileHandleLike>,
  ): Promise<void> {
    const controller = new AbortController();
    this.abortControllers.set(id, controller);
    const url = workspaceDownloadUrl(sessionId, filePath);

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

      await this.streamResponseToFileHandle(id, response, fileName, totalBytes, handle, controller);
    } catch (error) {
      if (controller.signal.aborted) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.markFailed(id, "network", undefined, detail);
    } finally {
      if (this.abortControllers.get(id) === controller) {
        this.abortControllers.delete(id);
      }
    }
  }

  private async streamResponseToFileHandle(
    id: string,
    response: Response,
    fileName: string,
    totalBytes: number | null,
    handle: FileSystemFileHandleLike,
    controller: AbortController,
  ): Promise<void> {
    this.updateItem(id, (current) => ({
      ...current,
      fileName,
      phase: "downloading",
      totalBytes,
    }));

    const writable = await handle.createWritable();
    let downloadedBytes = 0;
    let lastSampleTime = this.now();
    let lastSampleBytes = 0;
    let emaSpeed: number | null = null;
    let completed = false;

    try {
      if (!response.body || typeof response.body.getReader !== "function") {
        const buffer = await response.arrayBuffer();
        if (controller.signal.aborted) return;
        downloadedBytes = buffer.byteLength;
        await writable.write(new Uint8Array(buffer));
      } else {
        const reader = response.body.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (controller.signal.aborted) {
              void reader.cancel().catch(() => undefined);
              return;
            }
            if (done) break;
            if (value && value.byteLength > 0) {
              const copy = new Uint8Array(new ArrayBuffer(value.byteLength));
              copy.set(value);
              await writable.write(copy);
              if (controller.signal.aborted) {
                void reader.cancel().catch(() => undefined);
                return;
              }
              downloadedBytes += value.byteLength;
              const nowMs = this.now();
              const deltaMs = nowMs - lastSampleTime;
              if (deltaMs >= SPEED_SAMPLE_MIN_MS) {
                const deltaBytes = downloadedBytes - lastSampleBytes;
                const instant = (deltaBytes * 1000) / deltaMs;
                emaSpeed = updateEmaSpeed(emaSpeed, instant);
                lastSampleTime = nowMs;
                lastSampleBytes = downloadedBytes;
                this.updateItem(id, (current) => ({
                  ...current,
                  fileName,
                  phase: "downloading",
                  downloadedBytes,
                  totalBytes,
                  speedBytesPerSec: emaSpeed,
                  etaSeconds: computeEtaSeconds(downloadedBytes, totalBytes, emaSpeed),
                }));
              }
            }
          }
        } finally {
          reader.releaseLock();
        }
      }
      await writable.close();
      completed = true;
      this.updateItem(id, (current) => ({
        ...current,
        fileName,
        phase: "completed",
        downloadedBytes,
        totalBytes: totalBytes ?? downloadedBytes,
        speedBytesPerSec: null,
        etaSeconds: null,
        finishedAt: this.now(),
      }));
    } finally {
      if (!completed) {
        await (writable.abort?.() ?? writable.close()).catch(() => undefined);
      }
    }
  }

  private async startIosPwaDownload(
    id: string,
    sessionId: string,
    filePath: string,
    initialFileName: string,
    knownSize: number | null,
  ): Promise<void> {
    let activeController = new AbortController();
    this.abortControllers.set(id, activeController);
    const url = workspaceDownloadUrl(sessionId, filePath);
    const tunnelOnly = this.isRelayV2ActiveImpl() || this.isRelayV2NoSwImpl();
    const canTryShare = this.supportsShare();
    const preopenedWindow =
      tunnelOnly || canTryShare ? null : this.openWindow("about:blank", "_blank");

    const openTicketSheet = async (win: Window | null, signal: AbortSignal): Promise<void> => {
      const response = await this.fetchImpl("/api/workspace-file/download-ticket", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId, path: filePath }),
        signal,
      });
      if (signal.aborted) {
        if (win && !win.closed) win.close();
        return;
      }
      if (!response.ok) {
        if (win && !win.closed) win.close();
        const detail = await readShortErrorText(response);
        if (signal.aborted) return;
        this.markFailed(id, mapHttpStatusToErrorCode(response.status), response.status, detail);
        return;
      }
      const payload = (await response.json()) as { ticket?: unknown; name?: unknown };
      if (signal.aborted) {
        if (win && !win.closed) win.close();
        return;
      }
      if (typeof payload.ticket !== "string" || payload.ticket.length === 0) {
        if (win && !win.closed) win.close();
        this.markFailed(id, "unknown", undefined, "missing download ticket");
        return;
      }
      const ticketUrl = `/api/workspace-file/download?ticket=${encodeURIComponent(payload.ticket)}`;
      const resolvedName =
        typeof payload.name === "string" && payload.name.length > 0
          ? payload.name
          : initialFileName;
      if (win && !win.closed) {
        win.location.replace(ticketUrl);
        this.updateItem(id, (current) => ({
          ...current,
          fileName: resolvedName,
          phase: "handed_off",
          speedBytesPerSec: null,
          etaSeconds: null,
          finishedAt: this.now(),
        }));
        return;
      }
      this.updateItem(id, (current) => ({
        ...current,
        fileName: resolvedName,
        phase: "ready_action",
        speedBytesPerSec: null,
        etaSeconds: null,
        iosReady: { kind: "open", url: ticketUrl, name: resolvedName },
      }));
    };

    try {
      if (!tunnelOnly && !canTryShare) {
        await openTicketSheet(preopenedWindow, activeController.signal);
        return;
      }
      if (knownSize !== null && knownSize > MOBILE_BROWSER_MEMORY_LIMIT_BYTES) {
        if (tunnelOnly) {
          this.markFailed(
            id,
            "too_large",
            undefined,
            formatBytes(MOBILE_BROWSER_MEMORY_LIMIT_BYTES),
          );
          return;
        }
        await openTicketSheet(null, activeController.signal);
        return;
      }
      const response = await this.fetchImpl(url, {
        credentials: "same-origin",
        signal: activeController.signal,
      });
      if (activeController.signal.aborted) return;
      if (!response.ok) {
        const detail = await readShortErrorText(response);
        if (activeController.signal.aborted) return;
        this.markFailed(id, mapHttpStatusToErrorCode(response.status), response.status, detail);
        return;
      }
      const fileName =
        parseContentDispositionFilename(response.headers.get("content-disposition")) ??
        initialFileName;
      const rawLength = response.headers.get("content-length");
      const parsedLength = rawLength !== null && rawLength !== "" ? Number(rawLength) : Number.NaN;
      const totalBytes = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : null;
      if (totalBytes !== null && totalBytes > MOBILE_BROWSER_MEMORY_LIMIT_BYTES) {
        activeController.abort();
        if (tunnelOnly) {
          this.markFailed(
            id,
            "too_large",
            undefined,
            formatBytes(MOBILE_BROWSER_MEMORY_LIMIT_BYTES),
          );
          return;
        }
        activeController = new AbortController();
        this.abortControllers.set(id, activeController);
        await openTicketSheet(null, activeController.signal);
        return;
      }
      const streamed = await this.readStreamWithProgress(
        id,
        response,
        fileName,
        totalBytes,
        MOBILE_BROWSER_MEMORY_LIMIT_BYTES,
        activeController,
      );
      if (!streamed) return;
      if (streamed.kind === "exceeded") {
        if (tunnelOnly) {
          this.markFailed(
            id,
            "too_large",
            undefined,
            formatBytes(MOBILE_BROWSER_MEMORY_LIMIT_BYTES),
          );
          return;
        }
        activeController = new AbortController();
        this.abortControllers.set(id, activeController);
        await openTicketSheet(null, activeController.signal);
        return;
      }
      const blob = new Blob(streamed.chunks, { type: inferMimeType(fileName) });
      const completeWithBlob = (): void => {
        this.saveBlob(blob, fileName);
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
      };
      const shareFile = this.pickShareableFile(blob, fileName);
      if (!shareFile) {
        if (tunnelOnly) {
          completeWithBlob();
          return;
        }
        await openTicketSheet(null, activeController.signal);
        return;
      }
      try {
        await this.invokeShare(shareFile);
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
      } catch (cause) {
        if (cause instanceof DOMException && cause.name === "AbortError") {
          this.markCancelled(id, fileName);
          return;
        }
        if (cause instanceof DOMException && cause.name === "NotAllowedError") {
          this.updateItem(id, (current) => ({
            ...current,
            fileName,
            phase: "ready_action",
            downloadedBytes: streamed.bytes,
            totalBytes: totalBytes ?? streamed.bytes,
            speedBytesPerSec: null,
            etaSeconds: null,
            iosReady: { kind: "share", file: shareFile, name: fileName },
          }));
          return;
        }
        if (tunnelOnly) {
          completeWithBlob();
          return;
        }
        await openTicketSheet(null, activeController.signal);
      }
    } catch (error) {
      if (preopenedWindow && !preopenedWindow.closed) preopenedWindow.close();
      if (activeController.signal.aborted) return;
      const detail = error instanceof Error ? error.message : String(error);
      this.markFailed(id, "network", undefined, detail);
    } finally {
      if (this.abortControllers.get(id) === activeController) {
        this.abortControllers.delete(id);
      }
    }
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
    const combined = [item, ...this.state.items];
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
