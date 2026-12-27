/**
 * Client-side remote download handoff for streamed sidebar browser tabs.
 *
 * Resolution order when a host-side download finishes (or when the user taps Save):
 * 1. Explicit `onRemoteDownload` callback (or registered plugin handler) for upper layers such as
 *    `WorkspaceDownloadManager`.
 * 2. Mobile native streaming bridge (`window.__codexhostMobileDownloads`, v1 chunked
 *    `begin / writeChunk / finish` protocol).
 * 3. Safe same-origin browser anchor download fallback.
 */

import {
  SIDEBAR_BROWSER_DOWNLOAD_BRIDGE_SYMBOL,
  SIDEBAR_BROWSER_DOWNLOADS_PATH,
  type SidebarBrowserDownloadEventHandler,
  type SidebarBrowserRemoteDownloadLifecycleEvent,
} from "@codexhost/shared-contracts/sidebar-browser";

const MOBILE_BRIDGE_CHUNK_BYTES = 256 * 1024;

/** Descriptor passed to upper-layer download handlers when a host-side download completes. */
export interface RemoteDownloadDescriptor {
  readonly id: string;
  readonly url: string;
  readonly fileName: string;
  readonly sizeBytes?: number;
}

export type RemoteDownloadHandler = (download: RemoteDownloadDescriptor) => void | Promise<void>;

/** Mobile shell v1 streaming download bridge (`window.__codexhostMobileDownloads`). */
export interface MobileDownloadsBridgeV1 {
  readonly version: 1;
  readonly platform?: "ios" | "android";
  begin(params: {
    readonly id: string;
    readonly fileName: string;
    readonly mimeType?: string;
    readonly totalBytes?: number | null;
  }): Promise<void> | void;
  writeChunk(params: { readonly id: string; readonly dataBase64: string }): Promise<void> | void;
  finish(params: { readonly id: string }): Promise<unknown> | unknown;
  open?(params: { readonly id: string }): Promise<void> | void;
  abort(params: { readonly id: string }): Promise<void> | void;
}

type MobileDownloadsWindow = Window & {
  __codexhostMobileDownloads?: Partial<MobileDownloadsBridgeV1>;
};

type DownloadBridgeGlobal = typeof globalThis & {
  [SIDEBAR_BROWSER_DOWNLOAD_BRIDGE_SYMBOL]?: SidebarBrowserDownloadEventHandler;
};

let registeredRemoteDownloadHandler: RemoteDownloadHandler | undefined;

/**
 * Register a package-level handler for completed remote sidebar browser downloads.
 * Intended for upper-layer plugins (such as `ui-codexhost`) to hand off to `WorkspaceDownloadManager`.
 */
export function registerSidebarBrowserDownloadHandler(handler: RemoteDownloadHandler): () => void {
  registeredRemoteDownloadHandler = handler;
  return () => {
    if (registeredRemoteDownloadHandler === handler) {
      registeredRemoteDownloadHandler = undefined;
    }
  };
}

export function getRegisteredSidebarBrowserDownloadHandler(): RemoteDownloadHandler | undefined {
  return registeredRemoteDownloadHandler;
}

/**
 * Register a unified lifecycle handler (`started` / `completed` / `failed`) on `globalThis` so
 * the global `DownloadTray` owns all sidebar browser download progress and error presentation.
 */
export function registerSidebarBrowserDownloadEventHandler(
  handler: SidebarBrowserDownloadEventHandler,
  targetGlobal: typeof globalThis = globalThis,
): () => void {
  const host = targetGlobal as DownloadBridgeGlobal;
  host[SIDEBAR_BROWSER_DOWNLOAD_BRIDGE_SYMBOL] = handler;
  return () => {
    if (host[SIDEBAR_BROWSER_DOWNLOAD_BRIDGE_SYMBOL] === handler) {
      delete host[SIDEBAR_BROWSER_DOWNLOAD_BRIDGE_SYMBOL];
    }
  };
}

export function getRegisteredSidebarBrowserDownloadEventHandler(
  targetGlobal: typeof globalThis = globalThis,
): SidebarBrowserDownloadEventHandler | undefined {
  return (targetGlobal as DownloadBridgeGlobal)[SIDEBAR_BROWSER_DOWNLOAD_BRIDGE_SYMBOL];
}

/** Resolve the authenticated download URL against `document.baseURI` for subpath deployments. */
export function sidebarBrowserDownloadUrl(downloadId: string): string {
  const path = `${SIDEBAR_BROWSER_DOWNLOADS_PATH}/${encodeURIComponent(downloadId)}`;
  if (typeof document !== "undefined" && typeof document.baseURI === "string" && document.baseURI) {
    try {
      return new URL(path.slice(1), document.baseURI).href;
    } catch {
      return path;
    }
  }
  return path;
}

/** Detect the v1 mobile native chunked download bridge if exposed on `window`. */
export function getMobileDownloadsBridge(
  targetWindow: Window | undefined = typeof window === "undefined" ? undefined : window,
): MobileDownloadsBridgeV1 | undefined {
  const candidate = (targetWindow as MobileDownloadsWindow | undefined)?.__codexhostMobileDownloads;
  if (
    candidate === undefined ||
    candidate === null ||
    typeof candidate !== "object" ||
    candidate.version !== 1 ||
    typeof candidate.begin !== "function" ||
    typeof candidate.writeChunk !== "function" ||
    typeof candidate.finish !== "function" ||
    typeof candidate.abort !== "function"
  ) {
    return undefined;
  }
  return candidate as MobileDownloadsBridgeV1;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  const stride = 0x8000;
  for (let offset = 0; offset < bytes.byteLength; offset += stride) {
    const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + stride));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

async function writeChunkedToMobileBridge(
  bridge: MobileDownloadsBridgeV1,
  id: string,
  bytes: Uint8Array,
): Promise<void> {
  for (let offset = 0; offset < bytes.byteLength; offset += MOBILE_BRIDGE_CHUNK_BYTES) {
    const slice = bytes.subarray(
      offset,
      Math.min(bytes.byteLength, offset + MOBILE_BRIDGE_CHUNK_BYTES),
    );
    await bridge.writeChunk({ id, dataBase64: bytesToBase64(slice) });
  }
}

/** Stream one authenticated remote download into `window.__codexhostMobileDownloads`. */
export async function streamToMobileDownloadsBridge(
  bridge: MobileDownloadsBridgeV1,
  download: RemoteDownloadDescriptor,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<void> {
  const response = await fetchImpl(download.url, { credentials: "same-origin" });
  if (!response.ok) {
    throw new Error(`HTTP ${String(response.status)}`);
  }
  const contentLengthHeader = response.headers.get("content-length");
  const parsedLength =
    contentLengthHeader !== null && /^\d+$/u.test(contentLengthHeader)
      ? Number(contentLengthHeader)
      : download.sizeBytes;
  const mimeType =
    response.headers.get("content-type")?.split(";", 1)[0]?.trim() || "application/octet-stream";

  await bridge.begin({
    id: download.id,
    fileName: download.fileName,
    mimeType,
    totalBytes: parsedLength ?? null,
  });

  try {
    const reader = response.body?.getReader();
    if (reader !== undefined) {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value !== undefined && value.byteLength > 0) {
            await writeChunkedToMobileBridge(bridge, download.id, value);
          }
        }
      } finally {
        reader.releaseLock();
      }
    } else {
      const buffer = new Uint8Array(await response.arrayBuffer());
      if (buffer.byteLength > 0) {
        await writeChunkedToMobileBridge(bridge, download.id, buffer);
      }
    }
    await bridge.finish({ id: download.id });
  } catch (error) {
    try {
      await bridge.abort({ id: download.id });
    } catch {
      // Preserve the original streaming error.
    }
    throw error;
  }
}

/** Trigger a same-origin browser anchor download without loading file bytes into JS memory. */
export function triggerBrowserDownload(url: string, fileName: string): void {
  if (typeof document === "undefined" || !document.body) return;
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export interface DispatchRemoteDownloadOptions {
  readonly onRemoteDownload?: RemoteDownloadHandler;
  readonly targetWindow?: Window;
  readonly fetchImpl?: typeof fetch;
  readonly triggerAnchor?: (url: string, fileName: string) => void;
}

export type RemoteDownloadDispatchKind = "callback" | "mobile-bridge" | "browser-anchor";

/**
 * Deliver a completed remote download using the highest-priority available mechanism:
 * explicit/registered callback -> mobile streaming bridge -> browser anchor fallback.
 */
export async function dispatchRemoteDownload(
  download: RemoteDownloadDescriptor,
  options: DispatchRemoteDownloadOptions = {},
): Promise<RemoteDownloadDispatchKind> {
  const handler = options.onRemoteDownload ?? registeredRemoteDownloadHandler;
  if (handler !== undefined) {
    await handler(download);
    return "callback";
  }
  const bridge = getMobileDownloadsBridge(options.targetWindow);
  if (bridge !== undefined) {
    await streamToMobileDownloadsBridge(bridge, download, options.fetchImpl);
    return "mobile-bridge";
  }
  const trigger = options.triggerAnchor ?? triggerBrowserDownload;
  trigger(download.url, download.fileName);
  return "browser-anchor";
}

export interface DispatchSidebarBrowserDownloadEventOptions extends DispatchRemoteDownloadOptions {
  readonly onDownloadEvent?: SidebarBrowserDownloadEventHandler;
  readonly targetGlobal?: typeof globalThis;
}

/**
 * Forward a server-pushed sidebar browser download lifecycle event (`started` / `completed` / `failed`)
 * to the registered unified tray bridge when present; otherwise fall back on `completed` to direct
 * callback / mobile bridge / browser anchor handoff.
 */
export async function dispatchSidebarBrowserDownloadEvent(
  event: SidebarBrowserRemoteDownloadLifecycleEvent,
  options: DispatchSidebarBrowserDownloadEventOptions = {},
): Promise<"event-bridge" | RemoteDownloadDispatchKind | "ignored"> {
  const eventHandler =
    options.onDownloadEvent ??
    getRegisteredSidebarBrowserDownloadEventHandler(options.targetGlobal);
  if (eventHandler !== undefined) {
    await eventHandler(event);
    return "event-bridge";
  }
  if (event.state !== "completed") return "ignored";
  return dispatchRemoteDownload(
    {
      id: event.downloadId,
      url: event.url,
      fileName: event.fileName,
      ...(event.sizeBytes === undefined ? {} : { sizeBytes: event.sizeBytes }),
    },
    options,
  );
}
