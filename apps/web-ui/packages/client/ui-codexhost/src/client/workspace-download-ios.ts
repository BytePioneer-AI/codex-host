/**
 * iOS Safari and iOS standalone PWA download flows.
 * Extracted from `workspace-downloads.ts` so platform-specific ticket/share/ready_action
 * orchestration stays cohesive and easy to audit.
 */
import {
  formatBytes,
  inferMimeType,
  mapHttpStatusToErrorCode,
  parseContentDispositionFilename,
  readResponseStreamWithProgress,
  readShortErrorText,
  workspaceDownloadUrl,
  type DownloadErrorCode,
  type StreamProgressSnapshot,
} from "./workspace-download-stream.ts";
import type { DownloadItem, IosReadyAction } from "./workspace-download-model.ts";

export interface IosDownloadCallbacks {
  readonly fetchImpl: typeof fetch;
  readonly now: () => number;
  readonly isRelayV2Active: () => boolean;
  readonly isRelayV2NoSw: () => boolean;
  readonly openWindow: (url: string, target: string) => Window | null;
  readonly saveBlobImpl: (blob: Blob, fileName: string) => void;
  readonly createObjectUrl: (blob: Blob) => string;
  readonly trackReadyObjectUrl: (id: string, url: string) => void;
  readonly supportsShare: () => boolean;
  readonly pickShareableFile: (blob: Blob, name: string) => File | null;
  readonly invokeShare: (file: File) => Promise<void>;
  readonly registerController: (id: string, controller: AbortController) => void;
  readonly releaseController: (id: string, controller: AbortController) => void;
  readonly updateItem: (id: string, updater: (item: DownloadItem) => DownloadItem) => void;
  readonly markCancelled: (id: string, fileName?: string) => void;
  readonly markFailed: (
    id: string,
    errorCode: DownloadErrorCode,
    httpStatus?: number,
    errorDetail?: string,
  ) => void;
}

/**
 * Complete an async Blob save on iOS Safari / iOS PWA without risking a silently blocked
 * post-async `a.click()`: prefers Web Share, and falls back to an explicit `ready_action`
 * (either Share or a fresh-gesture Blob `<a download>` link).
 */
export async function completeIosBlobTransfer(
  callbacks: IosDownloadCallbacks,
  params: {
    readonly id: string;
    readonly blob: Blob;
    readonly fileName: string;
    readonly downloadedBytes: number;
    readonly totalBytes: number | null;
  },
): Promise<void> {
  const { id, blob, fileName, downloadedBytes, totalBytes } = params;
  const shareFile = callbacks.pickShareableFile(blob, fileName);
  if (shareFile !== null) {
    try {
      await callbacks.invokeShare(shareFile);
      callbacks.updateItem(id, (current) => ({
        ...current,
        fileName,
        phase: "completed",
        destination: "share_sheet",
        downloadedBytes,
        totalBytes: totalBytes ?? downloadedBytes,
        speedBytesPerSec: null,
        etaSeconds: null,
        finishedAt: callbacks.now(),
      }));
      return;
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") {
        callbacks.markCancelled(id, fileName);
        return;
      }
      if (cause instanceof DOMException && cause.name === "NotAllowedError") {
        callbacks.updateItem(id, (current) => ({
          ...current,
          fileName,
          phase: "ready_action",
          downloadedBytes,
          totalBytes: totalBytes ?? downloadedBytes,
          speedBytesPerSec: null,
          etaSeconds: null,
          iosReady: { kind: "share", file: shareFile, name: fileName },
        }));
        return;
      }
    }
  }

  const objectUrl = callbacks.createObjectUrl(blob);
  callbacks.trackReadyObjectUrl(id, objectUrl);
  callbacks.updateItem(id, (current) => ({
    ...current,
    fileName,
    phase: "ready_action",
    downloadedBytes,
    totalBytes: totalBytes ?? downloadedBytes,
    speedBytesPerSec: null,
    etaSeconds: null,
    iosReady: { kind: "download", url: objectUrl, name: fileName },
  }));
}

export async function runIosSafariFetchDownload(
  callbacks: IosDownloadCallbacks,
  params: {
    readonly id: string;
    readonly url: string;
    readonly initialFileName: string;
    readonly memoryLimit: number;
    readonly explicitMimeType?: string;
  },
): Promise<void> {
  const { id, url, initialFileName, memoryLimit, explicitMimeType } = params;
  const controller = new AbortController();
  callbacks.registerController(id, controller);
  const tunnelOnly = callbacks.isRelayV2Active() || callbacks.isRelayV2NoSw();

  try {
    const response = await callbacks.fetchImpl(url, {
      credentials: "same-origin",
      signal: controller.signal,
    });
    if (controller.signal.aborted) return;
    if (!response.ok) {
      const detail = await readShortErrorText(response);
      if (controller.signal.aborted) return;
      callbacks.markFailed(id, mapHttpStatusToErrorCode(response.status), response.status, detail);
      return;
    }

    const fileName =
      parseContentDispositionFilename(response.headers.get("content-disposition")) ??
      initialFileName;
    const rawLength = response.headers.get("content-length");
    const parsedLength = rawLength !== null && rawLength !== "" ? Number(rawLength) : Number.NaN;
    const totalBytes = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : null;

    if (totalBytes !== null && totalBytes > memoryLimit) {
      controller.abort();
      if (tunnelOnly) {
        callbacks.markFailed(id, "too_large", undefined, formatBytes(memoryLimit));
        return;
      }
      const ready: IosReadyAction = { kind: "open", url, name: fileName };
      callbacks.updateItem(id, (current) => ({
        ...current,
        fileName,
        phase: "ready_action",
        totalBytes,
        speedBytesPerSec: null,
        etaSeconds: null,
        iosReady: ready,
      }));
      return;
    }

    const streamed = await readResponseStreamWithProgress({
      response,
      totalBytes,
      memoryLimit,
      controller,
      now: callbacks.now,
      onStart: () => {
        callbacks.updateItem(id, (current) => ({
          ...current,
          fileName,
          phase: "downloading",
          totalBytes,
        }));
      },
      onProgress: (progress: StreamProgressSnapshot) => {
        callbacks.updateItem(id, (current) => ({
          ...current,
          fileName,
          phase: "downloading",
          downloadedBytes: progress.downloadedBytes,
          totalBytes,
          speedBytesPerSec: progress.speedBytesPerSec,
          etaSeconds: progress.etaSeconds,
        }));
      },
    });
    if (!streamed) return;
    if (streamed.kind === "exceeded") {
      if (tunnelOnly) {
        callbacks.markFailed(id, "too_large", undefined, formatBytes(memoryLimit));
        return;
      }
      callbacks.updateItem(id, (current) => ({
        ...current,
        fileName,
        phase: "ready_action",
        speedBytesPerSec: null,
        etaSeconds: null,
        iosReady: { kind: "open", url, name: fileName },
      }));
      return;
    }

    const rawContentType = response.headers.get("content-type")?.split(";")[0]?.trim();
    const mimeType =
      (rawContentType && rawContentType.length > 0 ? rawContentType : undefined) ??
      explicitMimeType ??
      inferMimeType(fileName);
    const blob = new Blob(streamed.chunks, { type: mimeType });
    await completeIosBlobTransfer(callbacks, {
      id,
      blob,
      fileName,
      downloadedBytes: streamed.bytes,
      totalBytes,
    });
  } catch (error) {
    if (controller.signal.aborted) return;
    const detail = error instanceof Error ? error.message : String(error);
    callbacks.markFailed(id, "network", undefined, detail);
  } finally {
    callbacks.releaseController(id, controller);
  }
}

export async function runIosPwaWorkspaceDownload(
  callbacks: IosDownloadCallbacks,
  params: {
    readonly id: string;
    readonly sessionId: string;
    readonly filePath: string;
    readonly initialFileName: string;
    readonly knownSize: number | null;
    readonly memoryLimitBytes: number;
  },
): Promise<void> {
  const { id, sessionId, filePath, initialFileName, knownSize, memoryLimitBytes } = params;
  let activeController = new AbortController();
  callbacks.registerController(id, activeController);
  const url = workspaceDownloadUrl(sessionId, filePath);
  const tunnelOnly = callbacks.isRelayV2Active() || callbacks.isRelayV2NoSw();
  const canTryShare = callbacks.supportsShare();
  const preopenedWindow =
    tunnelOnly || canTryShare ? null : callbacks.openWindow("about:blank", "_blank");

  const openTicketSheet = async (win: Window | null, signal: AbortSignal): Promise<void> => {
    const response = await callbacks.fetchImpl("/api/workspace-file/download-ticket", {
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
      callbacks.markFailed(id, mapHttpStatusToErrorCode(response.status), response.status, detail);
      return;
    }
    const payload = (await response.json()) as { ticket?: unknown; name?: unknown };
    if (signal.aborted) {
      if (win && !win.closed) win.close();
      return;
    }
    if (typeof payload.ticket !== "string" || payload.ticket.length === 0) {
      if (win && !win.closed) win.close();
      callbacks.markFailed(id, "unknown", undefined, "missing download ticket");
      return;
    }
    const ticketUrl = `/api/workspace-file/download?ticket=${encodeURIComponent(payload.ticket)}`;
    const resolvedName =
      typeof payload.name === "string" && payload.name.length > 0 ? payload.name : initialFileName;
    if (win && !win.closed) {
      win.location.replace(ticketUrl);
      callbacks.updateItem(id, (current) => ({
        ...current,
        fileName: resolvedName,
        phase: "handed_off",
        speedBytesPerSec: null,
        etaSeconds: null,
        finishedAt: callbacks.now(),
      }));
      return;
    }
    callbacks.updateItem(id, (current) => ({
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
    if (knownSize !== null && knownSize > memoryLimitBytes) {
      if (tunnelOnly) {
        callbacks.markFailed(id, "too_large", undefined, formatBytes(memoryLimitBytes));
        return;
      }
      await openTicketSheet(null, activeController.signal);
      return;
    }
    const response = await callbacks.fetchImpl(url, {
      credentials: "same-origin",
      signal: activeController.signal,
    });
    if (activeController.signal.aborted) return;
    if (!response.ok) {
      const detail = await readShortErrorText(response);
      if (activeController.signal.aborted) return;
      callbacks.markFailed(id, mapHttpStatusToErrorCode(response.status), response.status, detail);
      return;
    }
    const fileName =
      parseContentDispositionFilename(response.headers.get("content-disposition")) ??
      initialFileName;
    const rawLength = response.headers.get("content-length");
    const parsedLength = rawLength !== null && rawLength !== "" ? Number(rawLength) : Number.NaN;
    const totalBytes = Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : null;
    if (totalBytes !== null && totalBytes > memoryLimitBytes) {
      activeController.abort();
      if (tunnelOnly) {
        callbacks.markFailed(id, "too_large", undefined, formatBytes(memoryLimitBytes));
        return;
      }
      activeController = new AbortController();
      callbacks.registerController(id, activeController);
      await openTicketSheet(null, activeController.signal);
      return;
    }
    const streamed = await readResponseStreamWithProgress({
      response,
      totalBytes,
      memoryLimit: memoryLimitBytes,
      controller: activeController,
      now: callbacks.now,
      onStart: () => {
        callbacks.updateItem(id, (current) => ({
          ...current,
          fileName,
          phase: "downloading",
          totalBytes,
        }));
      },
      onProgress: (progress: StreamProgressSnapshot) => {
        callbacks.updateItem(id, (current) => ({
          ...current,
          fileName,
          phase: "downloading",
          downloadedBytes: progress.downloadedBytes,
          totalBytes,
          speedBytesPerSec: progress.speedBytesPerSec,
          etaSeconds: progress.etaSeconds,
        }));
      },
    });
    if (!streamed) return;
    if (streamed.kind === "exceeded") {
      if (tunnelOnly) {
        callbacks.markFailed(id, "too_large", undefined, formatBytes(memoryLimitBytes));
        return;
      }
      activeController = new AbortController();
      callbacks.registerController(id, activeController);
      await openTicketSheet(null, activeController.signal);
      return;
    }
    const blob = new Blob(streamed.chunks, { type: inferMimeType(fileName) });
    const completeWithBlob = (): void => {
      try {
        callbacks.saveBlobImpl(blob, fileName);
      } catch (saveError) {
        const detail = saveError instanceof Error ? saveError.message : String(saveError);
        callbacks.markFailed(id, "unknown", undefined, detail);
        return;
      }
      callbacks.updateItem(id, (current) => ({
        ...current,
        fileName,
        phase: "completed",
        downloadedBytes: streamed.bytes,
        totalBytes: totalBytes ?? streamed.bytes,
        speedBytesPerSec: null,
        etaSeconds: null,
        finishedAt: callbacks.now(),
      }));
    };
    const shareFile = callbacks.pickShareableFile(blob, fileName);
    if (!shareFile) {
      if (tunnelOnly) {
        completeWithBlob();
        return;
      }
      await openTicketSheet(null, activeController.signal);
      return;
    }
    try {
      await callbacks.invokeShare(shareFile);
      callbacks.updateItem(id, (current) => ({
        ...current,
        fileName,
        phase: "completed",
        destination: "share_sheet",
        downloadedBytes: streamed.bytes,
        totalBytes: totalBytes ?? streamed.bytes,
        speedBytesPerSec: null,
        etaSeconds: null,
        finishedAt: callbacks.now(),
      }));
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === "AbortError") {
        callbacks.markCancelled(id, fileName);
        return;
      }
      if (cause instanceof DOMException && cause.name === "NotAllowedError") {
        callbacks.updateItem(id, (current) => ({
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
    callbacks.markFailed(id, "network", undefined, detail);
  } finally {
    callbacks.releaseController(id, activeController);
  }
}
