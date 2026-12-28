/**
 * Unified client download dispatch connecting dispersed `ui-codexhost` download entry points
 * (group attachments, link menus, desktop screenshots, role portraits) to the active
 * `WorkspaceDownloadManager` and floating `DownloadTray`.
 */
import {
  getMobileDownloadBridge,
  saveExportedBlob,
  type SaveBlobDownloadRequest,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  DownloadItem,
  SaveBlobParams,
  StartUrlDownloadParams,
  WorkspaceDownloadManager,
} from "./workspace-downloads.ts";
import {
  isLazyWorkspaceDownloadManager,
  type WorkspaceDownloadHandle,
} from "./workspace-downloads-loader.ts";

let activeDownloadsHandle: WorkspaceDownloadHandle | null = null;

export function setActiveWorkspaceDownloads(handle: WorkspaceDownloadHandle | null): () => void {
  activeDownloadsHandle = handle;
  return () => {
    if (activeDownloadsHandle === handle) {
      activeDownloadsHandle = null;
    }
  };
}

export function getActiveWorkspaceDownloads(): WorkspaceDownloadHandle | null {
  return activeDownloadsHandle;
}

function resolvePeekedManager(
  handle: WorkspaceDownloadHandle | null,
): WorkspaceDownloadManager | undefined {
  if (handle === null) return undefined;
  return isLazyWorkspaceDownloadManager(handle) ? handle.peek() : handle;
}

async function resolveLoadedManager(
  handle: WorkspaceDownloadHandle | null,
): Promise<WorkspaceDownloadManager | undefined> {
  if (handle === null) return undefined;
  if (!isLazyWorkspaceDownloadManager(handle)) return handle;
  const loaded = await handle.load();
  return loaded ?? undefined;
}

/**
 * Trigger a tracked URL download through `WorkspaceDownloadManager` + `DownloadTray` when active.
 * Preserves synchronous user activation when the manager is already loaded.
 */
export async function startUnifiedUrlDownload(
  params: StartUrlDownloadParams,
): Promise<DownloadItem | undefined> {
  const handle = activeDownloadsHandle;
  const peeked = resolvePeekedManager(handle);
  if (peeked !== undefined) {
    const id = peeked.startUrlDownload(params);
    return peeked.whenSettled(id);
  }
  if (handle !== null) {
    const manager = await resolveLoadedManager(handle);
    if (manager !== undefined) {
      const id = manager.startUrlDownload({
        ...params,
        gestureMayHaveExpired: params.gestureMayHaveExpired ?? true,
      });
      return manager.whenSettled(id);
    }
  }

  // Standalone fallback when `ui-codexhost` plugin is not mounted (e.g. isolated component tests).
  const response = await fetch(params.url, { credentials: "same-origin" });
  if (!response.ok) {
    throw new Error(`HTTP ${String(response.status)}`);
  }
  const blob = await response.blob();
  const fileName = params.fileName?.trim() || "download";
  await saveExportedBlob({
    blob,
    fileName,
    ...(params.mimeType !== undefined ? { mimeType: params.mimeType } : {}),
  });
  return undefined;
}

/**
 * Save an in-memory Blob through `WorkspaceDownloadManager` + `DownloadTray` when active,
 * falling back to `saveExportedBlob` (which still honors `window.__codexhostMobileDownloads`).
 */
export async function saveUnifiedBlob(params: SaveBlobParams): Promise<void> {
  const manager = await resolveLoadedManager(activeDownloadsHandle);
  if (manager !== undefined) {
    await manager.saveBlob(params);
    return;
  }
  const fallbackRequest: SaveBlobDownloadRequest = {
    blob: params.blob,
    fileName: params.fileName,
    ...(params.mimeType !== undefined ? { mimeType: params.mimeType } : {}),
  };
  await saveExportedBlob(fallbackRequest);
}

/** True when a native mobile download bridge (`window.__codexhostMobileDownloads` v1) is present. */
export function hasMobileDownloadBridge(): boolean {
  return getMobileDownloadBridge() !== undefined;
}
