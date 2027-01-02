/**
 * Shared types, tray summary helpers, and desktop native bridge transitions for
 * `WorkspaceDownloadManager`.
 */
import type { SidebarBrowserRemoteDownloadLifecycleEvent } from "@codexhost/shared-contracts/sidebar-browser";
import type { MobileDownloadBridge } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  computeEtaSeconds,
  mapHttpStatusToErrorCode,
  updateEmaSpeed,
  type DownloadErrorCode,
  type FileSystemFileHandleLike,
} from "./workspace-download-stream.ts";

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

export type DownloadTransport =
  "desktop" | "mobile-shell" | "browser" | "browser-native" | "ios-pwa";

export type MobileDownloadPlatform = "ios" | "android";
export type MobileDownloadDestination = "downloads" | "share_sheet";

export type IosReadyAction =
  | { readonly kind: "share"; readonly file: File; readonly name: string }
  | { readonly kind: "download"; readonly url: string; readonly name: string }
  | { readonly kind: "open"; readonly url: string; readonly name: string };

export interface DownloadItem {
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
  readonly destination?: MobileDownloadDestination;
  readonly phase: DownloadPhase;
  readonly downloadedBytes: number;
  readonly totalBytes: number | null;
  readonly speedBytesPerSec: number | null;
  readonly etaSeconds: number | null;
  readonly savedPath?: string;
  readonly canReveal: boolean;
  readonly canOpen?: boolean;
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
  readonly mobileShellPlatform: MobileDownloadPlatform | null;
  readonly isMobileClient: boolean;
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

export interface StartUrlDownloadParams {
  readonly url: string;
  readonly fileName?: string;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
  readonly key?: string;
  readonly isRemote?: boolean;
  readonly gestureMayHaveExpired?: boolean;
}

export interface SaveBlobParams {
  readonly blob: Blob;
  readonly fileName: string;
  readonly mimeType?: string;
  readonly signal?: AbortSignal | undefined;
}

export interface WorkspaceDownloadManagerOptions {
  readonly desktopBridge?: ShellDownloadBridge | null;
  readonly mobileBridge?: MobileDownloadBridge | null;
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly isIosPwa?: () => boolean;
  readonly isIosBrowser?: () => boolean;
  readonly isMobileBrowser?: () => boolean;
  readonly mobileBrowserPlatform?: () => MobileDownloadPlatform | null;
  readonly isRelayV2NoSw?: () => boolean;
  readonly isRelayV2Active?: () => boolean;
  readonly memoryLimitBytes?: number;
  readonly triggerNativeDownload?: (url: string, fileName: string) => void;
  readonly saveBlob?: (blob: Blob, fileName: string) => void;
  readonly createObjectUrl?: (blob: Blob) => string;
  readonly revokeObjectUrl?: (url: string) => void;
  readonly showSaveFilePicker?:
    ((options?: { readonly suggestedName?: string }) => Promise<FileSystemFileHandleLike>) | null;
  readonly openWindow?: (url: string, target: string) => Window | null;
  readonly shareFile?: (file: File) => Promise<void>;
  readonly canShareFile?: (file: File) => boolean;
}

export type SidebarBrowserDownloadAction =
  | { readonly kind: "focus"; readonly id: string }
  | { readonly kind: "noop"; readonly id: string }
  | { readonly kind: "insert"; readonly item: DownloadItem }
  | {
      readonly kind: "launch";
      readonly id: string;
      readonly key: string;
      readonly params: StartUrlDownloadParams;
    }
  | {
      readonly kind: "fail";
      readonly id: string;
      readonly fileName: string;
      readonly error?: string;
    };

export const SIDEBAR_BROWSER_KEY_PREFIX = "sidebar-browser:";
export const MAX_SUPPRESSED_SIDEBAR_DOWNLOAD_IDS = 256;

export function recordSuppressedSidebarDownloadId(target: Set<string>, key: string): void {
  if (!key.startsWith(SIDEBAR_BROWSER_KEY_PREFIX)) return;
  const downloadId = key.slice(SIDEBAR_BROWSER_KEY_PREFIX.length);
  if (!downloadId) return;
  target.delete(downloadId);
  target.add(downloadId);
  while (target.size > MAX_SUPPRESSED_SIDEBAR_DOWNLOAD_IDS) {
    const oldest = target.values().next().value;
    if (oldest === undefined) break;
    target.delete(oldest);
  }
}

export function planSidebarBrowserDownloadEvent(params: {
  readonly event: SidebarBrowserRemoteDownloadLifecycleEvent;
  readonly existing: DownloadItem | undefined;
  readonly nextId: () => string;
  readonly transport: DownloadTransport;
  readonly mobilePlatform?: MobileDownloadPlatform;
  readonly now: number;
}): SidebarBrowserDownloadAction {
  const { event, existing, transport, mobilePlatform, now } = params;
  const key = `${SIDEBAR_BROWSER_KEY_PREFIX}${event.downloadId}`;
  if (event.state === "started") {
    if (existing) return { kind: "focus", id: existing.id };
    return {
      kind: "insert",
      item: buildSidebarBrowserDownloadItem({
        id: params.nextId(),
        key,
        event,
        transport,
        ...(mobilePlatform !== undefined ? { mobilePlatform } : {}),
        now,
      }),
    };
  }
  if (event.state === "completed") {
    if (existing && existing.phase !== "connecting") return { kind: "noop", id: existing.id };
    return {
      kind: "launch",
      id: existing?.id ?? params.nextId(),
      key,
      params: {
        key,
        url: event.url,
        fileName: event.fileName,
        ...(event.sizeBytes === undefined ? {} : { sizeBytes: event.sizeBytes }),
        gestureMayHaveExpired: true,
      },
    };
  }
  if (existing) {
    return {
      kind: "fail",
      id: existing.id,
      fileName: event.fileName || existing.fileName,
      ...(event.error === undefined ? {} : { error: event.error }),
    };
  }
  return {
    kind: "insert",
    item: buildSidebarBrowserDownloadItem({
      id: params.nextId(),
      key,
      event,
      transport,
      ...(mobilePlatform !== undefined ? { mobilePlatform } : {}),
      now,
      failed: true,
    }),
  };
}

export function buildSidebarBrowserDownloadItem(params: {
  readonly id: string;
  readonly key: string;
  readonly event: SidebarBrowserRemoteDownloadLifecycleEvent;
  readonly transport: DownloadTransport;
  readonly mobilePlatform?: MobileDownloadPlatform;
  readonly now: number;
  readonly failed?: boolean;
}): DownloadItem {
  return {
    id: params.id,
    key: params.key,
    sessionId: "",
    filePath: params.event.fileName,
    fileName: params.event.fileName,
    isRemote: false,
    transport: params.transport,
    ...(params.mobilePlatform !== undefined ? { mobilePlatform: params.mobilePlatform } : {}),
    phase: params.failed ? "failed" : "connecting",
    downloadedBytes: 0,
    totalBytes: null,
    speedBytesPerSec: null,
    etaSeconds: null,
    canReveal: false,
    ...(params.failed
      ? {
          errorCode: "native" as const,
          errorDetail: params.event.error,
          finishedAt: params.now,
        }
      : {}),
    startedAt: params.now,
    highlightSeq: 0,
  };
}

export function defaultIsIosBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  return (
    /iPad|iPhone|iPod/u.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

export function defaultIsIosStandalonePwa(): boolean {
  if (typeof window === "undefined" || typeof navigator === "undefined") return false;
  if (!defaultIsIosBrowser()) return false;
  return (
    window.matchMedia?.("(display-mode: standalone)").matches === true ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  );
}

export function defaultIsMobileBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Android|iPhone|iPad|iPod|Mobile/iu.test(navigator.userAgent);
}

export function defaultMobileBrowserPlatform(): MobileDownloadPlatform | null {
  if (defaultIsIosBrowser()) return "ios";
  if (typeof navigator !== "undefined" && /Android/iu.test(navigator.userAgent)) return "android";
  return null;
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

export function buildFallbackDesktopDownloadItem(
  event: NativeDownloadEvent,
  nowMs: number,
): DownloadItem | null {
  if (event.phase !== "completed" && event.phase !== "failed") return null;
  const name = event.fileName?.trim() || "download";
  return {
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
    startedAt: nowMs,
    finishedAt: nowMs,
    highlightSeq: 0,
  };
}

export function applyDesktopNativeEvent(
  current: DownloadItem,
  event: NativeDownloadEvent,
  nowMs: number,
): DownloadItem {
  if (current.phase === "completed" && event.phase !== "completed") return current;
  if (current.phase === "cancelled" && event.phase !== "cancelled") {
    if (!(current.transport === "desktop" && event.phase === "completed")) return current;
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
    const finalBytes = totalBytes !== null && downloadedBytes === 0 ? totalBytes : downloadedBytes;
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
      finishedAt: nowMs,
    };
  }
  if (event.phase === "cancelled") {
    return {
      ...current,
      fileName,
      phase: "cancelled",
      speedBytesPerSec: null,
      etaSeconds: null,
      finishedAt: nowMs,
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
      finishedAt: nowMs,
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
}
