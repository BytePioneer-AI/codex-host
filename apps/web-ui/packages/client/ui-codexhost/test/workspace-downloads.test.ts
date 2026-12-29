import { describe, expect, test, vi } from "vitest";
import {
  MOBILE_DOWNLOAD_CHUNK_BYTES,
  getMobileDownloadBridge,
  registerUnifiedBlobDownloadHandler,
  saveExportedBlob,
  type MobileDownloadBridge,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  DESKTOP_AUTO_HIDE_MS,
  MOBILE_AUTO_HIDE_MS,
  WEB_AUTO_HIDE_MS,
  itemSubtitle,
  resolveDownloadTrayAutoHideMs,
} from "../src/client/DownloadTray.tsx";
import {
  setActiveWorkspaceDownloads,
  startUnifiedUrlDownload,
} from "../src/client/download-dispatch.ts";
import {
  DESKTOP_BROWSER_MEMORY_LIMIT_BYTES,
  MOBILE_BROWSER_MEMORY_LIMIT_BYTES,
  WorkspaceDownloadManager,
  computeEtaSeconds,
  formatBytes,
  formatSpeed,
  parseContentDispositionFilename,
  summarizeDownloadTray,
  updateEmaSpeed,
  type DownloadItem,
  type NativeDownloadEvent,
  type ShellDownloadBridge,
} from "../src/client/workspace-downloads.ts";
import { en, zh, type ImportLocaleKey } from "./locale-test-dicts.ts";

function makeStreamResponse(
  chunks: Uint8Array[],
  headers: Record<string, string> = {},
  onChunk?: (index: number) => void,
): Response {
  let index = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      onChunk?.(index);
      controller.enqueue(chunks[index]!);
      index += 1;
    },
  });
  return new Response(body, { status: 200, headers });
}

describe("workspace-downloads helpers", () => {
  test("updateEmaSpeed smooths throughput and computeEtaSeconds estimates remaining time", () => {
    expect(updateEmaSpeed(null, 1000)).toBe(1000);
    expect(updateEmaSpeed(1000, 2000, 0.3)).toBeCloseTo(1300, 6);
    expect(updateEmaSpeed(1300, 0, 0.3)).toBeCloseTo(910, 6);

    expect(computeEtaSeconds(500, 1500, 500)).toBe(2);
    expect(computeEtaSeconds(1500, 1500, 500)).toBeNull();
    expect(computeEtaSeconds(500, null, 500)).toBeNull();
    expect(computeEtaSeconds(500, 1500, 0)).toBeNull();
  });

  test("parseContentDispositionFilename prefers RFC 5987 filename* and strips traversal", () => {
    expect(
      parseContentDispositionFilename(
        `attachment; filename="download.pdf"; filename*=UTF-8''${encodeURIComponent("测试 报告.pdf")}`,
      ),
    ).toBe("测试 报告.pdf");
    expect(parseContentDispositionFilename('attachment; filename="archive.tar.gz"')).toBe(
      "archive.tar.gz",
    );
    expect(parseContentDispositionFilename('attachment; filename="../../etc/passwd"')).toBe(
      "passwd",
    );
    expect(parseContentDispositionFilename('attachment; filename=".."')).toBeNull();
  });

  test("formats byte sizes and speeds cleanly", () => {
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(3.5 * 1024 * 1024)).toBe("3.5 MB");
    expect(formatSpeed(4.6 * 1024 * 1024)).toBe("4.6 MB/s");
    expect(formatSpeed(256 * 1024)).toBe("256 KB/s");
  });
});

describe("WorkspaceDownloadManager", () => {
  test("streams browser download, updates EMA speed, saves blob, and deduplicates active clicks", async () => {
    let clock = 1000;
    const saved: Array<{ size: number; name: string }> = [];
    const fetchSpy = vi.fn(async () =>
      makeStreamResponse(
        [new Uint8Array(1024), new Uint8Array(1024), new Uint8Array(1024)],
        {
          "content-length": "3072",
          "content-disposition": `attachment; filename="report.pdf"; filename*=UTF-8''${encodeURIComponent("报告.pdf")}`,
        },
        (index) => {
          clock += index === 0 ? 250 : 250;
        },
      ),
    );

    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      now: () => clock,
      isIosPwa: () => false,
      isMobileBrowser: () => false,
      saveBlob: (blob, name) => saved.push({ size: blob.size, name }),
      triggerNativeDownload: vi.fn(),
    });

    const id1 = mgr.start({ sessionId: "s1", filePath: "docs/report.pdf" });
    // Duplicate click while active focuses the existing item and does not start another fetch.
    const id2 = mgr.start({ sessionId: "s1", filePath: "docs/report.pdf" });
    expect(id2).toBe(id1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mgr.getSnapshot().highlightedId).toBe(id1);

    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items[0]?.phase).toBe("completed");
    });

    expect(saved).toEqual([{ size: 3072, name: "报告.pdf" }]);
    expect(mgr.getSnapshot().items[0]?.downloadedBytes).toBe(3072);
    expect(mgr.getSnapshot().items[0]?.totalBytes).toBe(3072);
    mgr.dispose();
  });

  test("does not deduplicate an explicit Save As behind an active preview download", () => {
    const picker = vi.fn(() =>
      Promise.resolve({
        createWritable: async () => ({
          write: async () => {},
          close: async () => {},
        }),
      }),
    );
    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      fetchImpl: vi.fn(() => new Promise<Response>(() => {})),
      isIosPwa: () => false,
      isMobileBrowser: () => false,
      showSaveFilePicker: picker,
      saveBlob: vi.fn(),
    });

    const previewId = mgr.start({ sessionId: "s1", filePath: "docs/report.pdf" });
    const saveAsId = mgr.start({ sessionId: "s1", filePath: "docs/report.pdf", saveAs: true });

    expect(saveAsId).not.toBe(previewId);
    expect(picker).toHaveBeenCalledWith({ suggestedName: "report.pdf" });
    mgr.dispose();
  });

  test("preserves Save As intent when retrying a failed picker download", async () => {
    let pickerAttempt = 0;
    const picker = vi.fn(async () => {
      pickerAttempt += 1;
      if (pickerAttempt === 1) throw new Error("picker failed");
      return {
        createWritable: async () => ({
          write: async () => {},
          close: async () => {},
        }),
      };
    });
    const fetchSpy = vi.fn(async () =>
      makeStreamResponse([new Uint8Array([1])], { "content-length": "1" }),
    );
    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      isIosPwa: () => false,
      isMobileBrowser: () => false,
      showSaveFilePicker: picker,
    });

    const firstId = mgr.start({
      sessionId: "web-remote:host:t1",
      filePath: "docs/report.pdf",
      saveAs: true,
    });
    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items[0]?.phase).toBe("failed");
    });

    const retryId = mgr.retry(firstId);
    expect(retryId).not.toBe(firstId);
    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items[0]?.phase).toBe("completed");
    });
    expect(picker).toHaveBeenCalledTimes(2);
    expect(mgr.getSnapshot().items[0]?.saveAs).toBe(true);
    mgr.dispose();
  });

  test("hands off files exceeding memory limit without buffering into browser RAM", async () => {
    const handedOff: Array<{ url: string; name: string }> = [];
    const fetchSpy = vi.fn();

    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      isIosPwa: () => false,
      isMobileBrowser: () => false,
      triggerNativeDownload: (url, name) => handedOff.push({ url, name }),
      saveBlob: vi.fn(),
    });

    const id = mgr.start({
      sessionId: "s1",
      filePath: "videos/huge.mkv",
      sizeBytes: DESKTOP_BROWSER_MEMORY_LIMIT_BYTES + 1,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(handedOff).toHaveLength(1);
    expect(handedOff[0]?.name).toBe("huge.mkv");
    expect(mgr.getSnapshot().items.find((i) => i.id === id)?.phase).toBe("handed_off");
    mgr.dispose();
  });

  test("aborts fetch and hands off when Content-Length or stream exceeds memory limit", async () => {
    const handedOff: Array<{ url: string; name: string }> = [];
    let aborted = false;
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () => {
        aborted = true;
      });
      return new Response(new ReadableStream({ start() {} }), {
        status: 200,
        headers: {
          "content-length": String(2048),
          "content-disposition": 'attachment; filename="big.bin"',
        },
      });
    });

    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      isIosPwa: () => false,
      isMobileBrowser: () => false,
      memoryLimitBytes: 1024,
      triggerNativeDownload: (url, name) => handedOff.push({ url, name }),
      saveBlob: vi.fn(),
    });

    mgr.start({ sessionId: "s1", filePath: "big.bin" });
    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items[0]?.phase).toBe("handed_off");
    });
    expect(aborted).toBe(true);
    expect(handedOff[0]?.name).toBe("big.bin");
    mgr.dispose();
  });

  test("maps HTTP error statuses clearly and supports retry", async () => {
    let attempt = 0;
    const fetchSpy = vi.fn(async () => {
      attempt += 1;
      if (attempt === 1) {
        return new Response("remote peer unavailable", { status: 503 });
      }
      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { "content-length": "3" },
      });
    });
    const saved: string[] = [];

    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      isIosPwa: () => false,
      isMobileBrowser: () => false,
      saveBlob: (_blob, name) => saved.push(name),
    });

    const id = mgr.start({ sessionId: "web-remote:host:t1", filePath: "a.txt" });
    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items[0]?.phase).toBe("failed");
    });
    expect(mgr.getSnapshot().items[0]?.errorCode).toBe("remote_unavailable");
    expect(mgr.getSnapshot().items[0]?.httpStatus).toBe(503);

    mgr.retry(id);
    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items[0]?.phase).toBe("completed");
    });
    expect(saved).toEqual(["a.txt"]);
    mgr.dispose();
  });

  test("delegates to Tauri desktop bridge and handles native progress, reveal, and fallback events", async () => {
    let emit: ((event: NativeDownloadEvent) => void) | undefined;
    const startMock = vi.fn(async () => undefined);
    const cancelMock = vi.fn(async () => true);
    const revealMock = vi.fn(async () => undefined);
    const bridge: ShellDownloadBridge = {
      start: startMock,
      cancel: cancelMock,
      reveal: revealMock,
      subscribe(listener) {
        emit = listener;
        return () => {
          emit = undefined;
        };
      },
    };

    const mgr = new WorkspaceDownloadManager({ desktopBridge: bridge });
    expect(mgr.getSnapshot().isDesktopShell).toBe(true);

    const id = mgr.start({ sessionId: "local-1", filePath: "dir/archive.zip" });
    expect(startMock).toHaveBeenCalledWith({
      id,
      sessionId: "local-1",
      path: "dir/archive.zip",
      suggestedName: "archive.zip",
    });

    emit?.({
      id,
      phase: "downloading",
      downloadedBytes: 512,
      totalBytes: 1024,
      speedBytesPerSec: 1024,
    });
    expect(mgr.getSnapshot().items[0]?.phase).toBe("downloading");
    expect(mgr.getSnapshot().items[0]?.speedBytesPerSec).toBe(1024);

    emit?.({
      id,
      phase: "completed",
      fileName: "archive (1).zip",
      downloadedBytes: 1024,
      totalBytes: 1024,
      savedPath: "/Users/demo/Downloads/archive (1).zip",
    });
    expect(mgr.getSnapshot().items[0]?.phase).toBe("completed");
    expect(mgr.getSnapshot().items[0]?.canReveal).toBe(true);
    expect(await mgr.reveal(id)).toBe(true);
    expect(revealMock).toHaveBeenCalledWith(id);

    // Fallback native event from WebView `on_download` (unknown id).
    emit?.({
      id: "webview-fallback-1",
      phase: "completed",
      fileName: "diagram.png",
      savedPath: "/Users/demo/Downloads/diagram.png",
    });
    expect(mgr.getSnapshot().items.some((i) => i.id === "webview-fallback-1")).toBe(true);
    mgr.dispose();
  });

  test("summarizeDownloadTray distinguishes cancelled and ready_action from completed", () => {
    const base = {
      id: "1",
      key: "s1\0a",
      sessionId: "s1",
      filePath: "a",
      fileName: "a",
      isRemote: false,
      transport: "browser" as const,
      downloadedBytes: 0,
      totalBytes: 100,
      speedBytesPerSec: null,
      etaSeconds: null,
      canReveal: false,
      startedAt: 1,
      highlightSeq: 0,
    };

    expect(summarizeDownloadTray([{ ...base, phase: "cancelled" }]).kind).toBe("cancelled");
    expect(summarizeDownloadTray([{ ...base, phase: "ready_action" }]).kind).toBe("ready_action");
    expect(
      summarizeDownloadTray([
        { ...base, id: "1", phase: "ready_action" },
        { ...base, id: "2", phase: "completed" },
      ]).kind,
    ).toBe("ready_action");
    expect(summarizeDownloadTray([{ ...base, phase: "completed" }]).kind).toBe("completed");
    expect(
      summarizeDownloadTray([
        { ...base, id: "1", phase: "failed" },
        { ...base, id: "2", phase: "ready_action" },
      ]).kind,
    ).toBe("failed");
  });

  test("iOS PWA ticket fetch failure after size-limit abort transitions to failed instead of hanging", async () => {
    let call = 0;
    const fetchSpy = vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: {
            "content-length": String(MOBILE_BROWSER_MEMORY_LIMIT_BYTES + 1024),
            "content-disposition": 'attachment; filename="huge.zip"',
          },
        });
      }
      throw new TypeError("network offline");
    });

    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      isIosPwa: () => true,
      canShareFile: () => true,
      shareFile: vi.fn(async () => undefined),
    });

    mgr.start({ sessionId: "s1", filePath: "huge.zip" });
    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items[0]?.phase).toBe("failed");
    });
    expect(mgr.getSnapshot().items[0]?.errorCode).toBe("network");
    mgr.dispose();
  });

  test("iOS share sheet AbortError keeps ready_action intact for retry, then completes on share success", async () => {
    let shareAttempt = 0;
    const shareMock = vi.fn(async () => {
      shareAttempt += 1;
      if (shareAttempt === 1) {
        throw new DOMException("User activation expired", "NotAllowedError");
      }
      if (shareAttempt === 2) {
        throw new DOMException("User cancelled share", "AbortError");
      }
    });

    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      fetchImpl: vi.fn(
        async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ) as unknown as typeof fetch,
      isIosPwa: () => true,
      canShareFile: () => true,
      shareFile: shareMock,
    });

    const id = mgr.start({ sessionId: "s1", filePath: "note.txt" });
    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items[0]?.phase).toBe("ready_action");
    });

    // User cancels share sheet: must remain ready_action with iosReady preserved.
    expect(await mgr.triggerIosReadyAction(id)).toBe(false);
    expect(mgr.getSnapshot().items[0]?.phase).toBe("ready_action");
    expect(mgr.getSnapshot().items[0]?.iosReady?.kind).toBe("share");

    // Second tap succeeds: transitions to completed and clears iosReady.
    expect(await mgr.triggerIosReadyAction(id)).toBe(true);
    expect(mgr.getSnapshot().items[0]?.phase).toBe("completed");
    expect(mgr.getSnapshot().items[0]?.iosReady).toBeUndefined();
    mgr.dispose();
  });

  test("desktop cancel race preserves native completed event and reveal capability", async () => {
    let emit: ((event: NativeDownloadEvent) => void) | undefined;
    let resolveCancel: ((accepted: boolean) => void) | undefined;
    const bridge: ShellDownloadBridge = {
      start: vi.fn(async () => undefined),
      cancel: vi.fn(
        () =>
          new Promise<boolean>((resolve) => {
            resolveCancel = resolve;
          }),
      ),
      reveal: vi.fn(async () => undefined),
      subscribe(listener) {
        emit = listener;
        return () => {
          emit = undefined;
        };
      },
    };

    const mgr = new WorkspaceDownloadManager({ desktopBridge: bridge });
    const id1 = mgr.start({ sessionId: "s1", filePath: "a.bin" });
    mgr.cancel(id1);
    // Cancel returned false because Rust already finished committing to disk.
    resolveCancel?.(false);
    await Promise.resolve();
    expect(mgr.getSnapshot().items.find((i) => i.id === id1)?.phase).toBe("connecting");
    emit?.({
      id: id1,
      phase: "completed",
      fileName: "a.bin",
      downloadedBytes: 512,
      totalBytes: 512,
      savedPath: "/tmp/Downloads/a.bin",
    });
    expect(mgr.getSnapshot().items.find((i) => i.id === id1)?.phase).toBe("completed");
    expect(mgr.getSnapshot().items.find((i) => i.id === id1)?.canReveal).toBe(true);

    // Even if cancel returned true right before Rust's completed event arrived, completed wins.
    const id2 = mgr.start({ sessionId: "s1", filePath: "b.bin" });
    mgr.cancel(id2);
    resolveCancel?.(true);
    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items.find((i) => i.id === id2)?.phase).toBe("cancelled");
    });
    emit?.({
      id: id2,
      phase: "completed",
      fileName: "b.bin",
      downloadedBytes: 1024,
      totalBytes: 1024,
      savedPath: "/tmp/Downloads/b.bin",
    });
    expect(mgr.getSnapshot().items.find((i) => i.id === id2)?.phase).toBe("completed");
    expect(mgr.getSnapshot().items.find((i) => i.id === id2)?.canReveal).toBe(true);
    mgr.dispose();
  });

  test("history cap trims only terminal items and never evicts active downloads", () => {
    let clock = 1000;
    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      fetchImpl: vi.fn(() => new Promise<Response>(() => {})) as unknown as typeof fetch,
      now: () => clock,
      isIosPwa: () => false,
      isMobileBrowser: () => false,
      triggerNativeDownload: vi.fn(),
    });

    const activeId = mgr.start({ sessionId: "s1", filePath: "active-file.bin" });
    for (let i = 0; i < 25; i += 1) {
      clock += 5000;
      mgr.start({
        sessionId: "s1",
        filePath: `huge-${i}.mkv`,
        sizeBytes: DESKTOP_BROWSER_MEMORY_LIMIT_BYTES + 1,
      });
    }

    const items = mgr.getSnapshot().items;
    expect(items.some((item) => item.id === activeId && item.phase === "connecting")).toBe(true);
    expect(items.filter((item) => item.phase === "handed_off")).toHaveLength(20);
    mgr.dispose();
  });

  test("debounces duplicate handed_off clicks within 2s and ignores error body after cancel", async () => {
    let clock = 10_000;
    const handedOff: string[] = [];
    let resolveErrText: ((text: string) => void) | undefined;
    const fetchSpy = vi.fn(async () => ({
      ok: false,
      status: 502,
      headers: new Headers(),
      text: () =>
        new Promise<string>((resolve) => {
          resolveErrText = resolve;
        }),
    }));

    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      now: () => clock,
      isIosPwa: () => false,
      isMobileBrowser: () => false,
      triggerNativeDownload: (_url, name) => handedOff.push(name),
    });

    const firstId = mgr.start({
      sessionId: "s1",
      filePath: "movie.mkv",
      sizeBytes: DESKTOP_BROWSER_MEMORY_LIMIT_BYTES + 1,
    });
    clock += 500;
    const dupId = mgr.start({
      sessionId: "s1",
      filePath: "movie.mkv",
      sizeBytes: DESKTOP_BROWSER_MEMORY_LIMIT_BYTES + 1,
    });
    expect(dupId).toBe(firstId);
    expect(handedOff).toHaveLength(1);

    clock += 2_500;
    const retryId = mgr.start({
      sessionId: "s1",
      filePath: "movie.mkv",
      sizeBytes: DESKTOP_BROWSER_MEMORY_LIMIT_BYTES + 1,
    });
    expect(retryId).not.toBe(firstId);
    expect(handedOff).toHaveLength(2);

    // Cancelling while awaiting HTTP error response text must stay cancelled, not failed.
    const errId = mgr.start({ sessionId: "s1", filePath: "err.txt" });
    await vi.waitFor(() => {
      expect(resolveErrText).toBeDefined();
    });
    mgr.cancel(errId);
    resolveErrText?.("bad gateway");
    await Promise.resolve();
    await Promise.resolve();
    expect(mgr.getSnapshot().items.find((i) => i.id === errId)?.phase).toBe("cancelled");
    mgr.dispose();
  });

  test.each([false, true])(
    "streams to the picker for oversized No-SW files or explicit Save As (saveAs=%s)",
    async (saveAs) => {
      const written: Uint8Array[] = [];
      let closed = false;
      const triggerNative = vi.fn();
      const picker = vi.fn(async () => ({
        createWritable: async () => ({
          write: async (chunk: Uint8Array<ArrayBuffer> | Blob) => {
            written.push(chunk instanceof Blob ? new Uint8Array(await chunk.arrayBuffer()) : chunk);
          },
          close: async () => {
            closed = true;
          },
        }),
      }));
      const fetchSpy = vi.fn(async () =>
        makeStreamResponse([new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])], {
          "content-length": "5",
        }),
      );

      const mgr = new WorkspaceDownloadManager({
        desktopBridge: null,
        fetchImpl: fetchSpy as unknown as typeof fetch,
        isIosPwa: () => false,
        isMobileBrowser: () => false,
        isRelayV2NoSw: () => !saveAs,
        memoryLimitBytes: 2,
        showSaveFilePicker: picker,
        triggerNativeDownload: triggerNative,
        saveBlob: vi.fn(),
      });

      mgr.start(
        saveAs
          ? { sessionId: "web-remote:example", filePath: "/repo/测试.pdf", saveAs: true }
          : { sessionId: "s1", filePath: "big.bin", sizeBytes: 5 },
      );
      expect(picker).toHaveBeenCalledWith({ suggestedName: saveAs ? "测试.pdf" : "big.bin" });
      await vi.waitFor(() => {
        expect(mgr.getSnapshot().items[0]?.phase).toBe("completed");
      });
      expect(triggerNative).not.toHaveBeenCalled();
      expect(closed).toBe(true);
      expect(written.reduce((sum, part) => sum + part.byteLength, 0)).toBe(5);
      mgr.dispose();
    },
  );

  test("Relay v2 No-SW without showSaveFilePicker fails with too_large instead of escaping tunnel", async () => {
    const triggerNative = vi.fn();
    const fetchSpy = vi.fn(async () =>
      makeStreamResponse([new Uint8Array(1024), new Uint8Array(1024)], {}),
    );

    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      isIosPwa: () => false,
      isMobileBrowser: () => false,
      isRelayV2NoSw: () => true,
      memoryLimitBytes: 512,
      showSaveFilePicker: null,
      triggerNativeDownload: triggerNative,
      saveBlob: vi.fn(),
    });

    // Known oversized file fails immediately without native download or network transfer.
    const id1 = mgr.start({ sessionId: "s1", filePath: "known-huge.bin", sizeBytes: 2048 });
    expect(mgr.getSnapshot().items.find((i) => i.id === id1)?.phase).toBe("failed");
    expect(mgr.getSnapshot().items.find((i) => i.id === id1)?.errorCode).toBe("too_large");
    expect(triggerNative).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();

    // Unknown size exceeding limit while streaming also fails with too_large, never handing off.
    const id2 = mgr.start({ sessionId: "s1", filePath: "stream-huge.bin" });
    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items.find((i) => i.id === id2)?.phase).toBe("failed");
    });
    expect(mgr.getSnapshot().items.find((i) => i.id === id2)?.errorCode).toBe("too_large");
    expect(triggerNative).not.toHaveBeenCalled();
    mgr.dispose();
  });

  test("Relay v2 iOS standalone PWA uses fetch + Blob/share and never opens ticket tabs", async () => {
    const openWindow = vi.fn(() => null);
    const saved: Array<{ size: number; name: string }> = [];
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("download-ticket")) {
        throw new Error("download-ticket must not be called in Relay v2 iOS PWA");
      }
      return new Response(new Uint8Array([10, 20, 30, 40]), {
        status: 200,
        headers: { "content-length": "4" },
      });
    });

    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      isIosPwa: () => true,
      isRelayV2Active: () => true,
      canShareFile: () => false,
      shareFile: vi.fn(async () => undefined),
      openWindow,
      saveBlob: (blob, name) => saved.push({ size: blob.size, name }),
    });

    const id1 = mgr.start({ sessionId: "s1", filePath: "notes.txt" });
    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items.find((i) => i.id === id1)?.phase).toBe("completed");
    });
    expect(openWindow).not.toHaveBeenCalled();
    expect(saved).toEqual([{ size: 4, name: "notes.txt" }]);

    // Oversized file in Relay v2 iOS PWA fails with too_large instead of ticket tab navigation.
    const id2 = mgr.start({
      sessionId: "s1",
      filePath: "movie.mp4",
      sizeBytes: MOBILE_BROWSER_MEMORY_LIMIT_BYTES + 1,
    });
    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items.find((i) => i.id === id2)?.phase).toBe("failed");
    });
    expect(mgr.getSnapshot().items.find((i) => i.id === id2)?.errorCode).toBe("too_large");
    expect(openWindow).not.toHaveBeenCalled();
    mgr.dispose();
  });

  test("getMobileDownloadBridge validates v1 contract and rejects malformed candidates", () => {
    const validBridge: MobileDownloadBridge = {
      version: 1,
      platform: "android",
      begin: vi.fn(async () => undefined),
      writeChunk: vi.fn(async () => undefined),
      finish: vi.fn(async () => ({ destination: "downloads" as const, canOpen: true })),
      open: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    };
    expect(
      getMobileDownloadBridge({ __codexhostMobileDownloads: validBridge } as unknown as Window),
    ).toBe(validBridge);
    expect(
      getMobileDownloadBridge({
        __codexhostMobileDownloads: { ...validBridge, version: 2 },
      } as unknown as Window),
    ).toBeUndefined();
    expect(
      getMobileDownloadBridge({
        __codexhostMobileDownloads: { ...validBridge, platform: "windows" },
      } as unknown as Window),
    ).toBeUndefined();
    expect(
      getMobileDownloadBridge({
        __codexhostMobileDownloads: { ...validBridge, abort: undefined },
      } as unknown as Window),
    ).toBeUndefined();
  });

  test("streams via mobile native bridge in <=256 KiB chunks without 50MB cap and supports open()", async () => {
    let clock = 1000;
    const chunksReceived: Uint8Array[] = [];
    const beginMock = vi.fn(async () => undefined);
    const writeChunkMock = vi.fn(async ({ dataBase64 }: { id: string; dataBase64: string }) => {
      const bytes = Uint8Array.from(atob(dataBase64), (ch) => ch.charCodeAt(0));
      expect(bytes.byteLength).toBeLessThanOrEqual(MOBILE_DOWNLOAD_CHUNK_BYTES);
      chunksReceived.push(bytes);
    });
    const finishMock = vi.fn(async () => ({
      savedPath: "/storage/emulated/0/Download/bundle.bin",
      destination: "downloads" as const,
      canOpen: true,
    }));
    const openMock = vi.fn(async () => undefined);
    const abortMock = vi.fn(async () => undefined);

    const mobileBridge: MobileDownloadBridge = {
      version: 1,
      platform: "android",
      begin: beginMock,
      writeChunk: writeChunkMock,
      finish: finishMock,
      open: openMock,
      abort: abortMock,
    };

    // Single network chunk > 256 KiB must be sliced into <= 256 KiB native bridge chunks.
    const payload = new Uint8Array(MOBILE_DOWNLOAD_CHUNK_BYTES * 2 + 123);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;

    const fetchSpy = vi.fn(async () =>
      makeStreamResponse(
        [payload],
        {
          "content-length": String(payload.byteLength),
          "content-type": "application/octet-stream",
        },
        () => {
          clock += 250;
        },
      ),
    );

    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      mobileBridge,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      now: () => clock,
      isRelayV2NoSw: () => true,
      isMobileBrowser: () => true,
    });

    expect(mgr.getSnapshot().mobileShellPlatform).toBe("android");
    expect(mgr.getSnapshot().isMobileClient).toBe(true);

    // Even with sizeBytes > 50MB in Relay v2 No-SW, mobile bridge streams with no memory cap.
    const id = mgr.start({
      sessionId: "s1",
      filePath: "exports/bundle.bin",
      sizeBytes: MOBILE_BROWSER_MEMORY_LIMIT_BYTES + 1024,
    });

    await vi.waitFor(() => {
      expect(mgr.getSnapshot().items[0]?.phase).toBe("completed");
    });

    expect(beginMock).toHaveBeenCalledWith({
      id,
      fileName: "bundle.bin",
      mimeType: "application/octet-stream",
      totalBytes: payload.byteLength,
    });
    expect(writeChunkMock).toHaveBeenCalledTimes(3);
    expect(finishMock).toHaveBeenCalledWith({ id });
    expect(abortMock).not.toHaveBeenCalled();

    const reconstructed = new Uint8Array(
      chunksReceived.reduce((sum, part) => sum + part.length, 0),
    );
    let offset = 0;
    for (const part of chunksReceived) {
      reconstructed.set(part, offset);
      offset += part.length;
    }
    expect(reconstructed).toEqual(payload);

    const item = mgr.getSnapshot().items[0]!;
    expect(item.transport).toBe("mobile-shell");
    expect(item.destination).toBe("downloads");
    expect(item.canOpen).toBe(true);
    expect(item.savedPath).toBe("/storage/emulated/0/Download/bundle.bin");

    expect(await mgr.open(id)).toBe(true);
    expect(openMock).toHaveBeenCalledWith({ id });
    mgr.dispose();
  });

  test("mobile native bridge falls back to arrayBuffer(), aborts on cancel, and marks failed on bridge error", async () => {
    const abortMock = vi.fn(async () => undefined);
    const writeChunkMock = vi.fn(async () => undefined);
    const finishMock = vi.fn(async () => ({ destination: "share_sheet" as const, canOpen: true }));
    const mobileBridge: MobileDownloadBridge = {
      version: 1,
      platform: "ios",
      begin: vi.fn(async () => undefined),
      writeChunk: writeChunkMock,
      finish: finishMock,
      open: vi.fn(async () => undefined),
      abort: abortMock,
    };

    // 1. Response without `body` stream falls back to `arrayBuffer()` slicing.
    const noBodyFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "image/png" }),
      body: null,
      arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer,
    }));
    const mgr1 = new WorkspaceDownloadManager({
      desktopBridge: null,
      mobileBridge,
      fetchImpl: noBodyFetch as unknown as typeof fetch,
    });
    const id1 = mgr1.startUrlDownload({ url: "/api/roles/avatar/demo.png", fileName: "demo.png" });
    await vi.waitFor(() => {
      expect(mgr1.getSnapshot().items.find((i) => i.id === id1)?.phase).toBe("completed");
    });
    expect(writeChunkMock).toHaveBeenCalledTimes(1);
    expect(mgr1.getSnapshot().items.find((i) => i.id === id1)?.destination).toBe("share_sheet");
    mgr1.dispose();

    // 2. Cancel mid-stream aborts AbortController AND calls bridge.abort once.
    let resolveWrite!: () => void;
    let fetchAborted = false;
    const cancelAbortMock = vi.fn(async () => undefined);
    const cancelBridge: MobileDownloadBridge = {
      version: 1,
      platform: "android",
      begin: vi.fn(async () => undefined),
      writeChunk: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveWrite = resolve;
          }),
      ),
      finish: vi.fn(async () => ({ destination: "downloads" as const, canOpen: true })),
      open: vi.fn(async () => undefined),
      abort: cancelAbortMock,
    };
    const cancelFetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      init?.signal?.addEventListener("abort", () => {
        fetchAborted = true;
      });
      return makeStreamResponse([new Uint8Array([9, 8, 7])]);
    });
    const mgr2 = new WorkspaceDownloadManager({
      desktopBridge: null,
      mobileBridge: cancelBridge,
      fetchImpl: cancelFetch as unknown as typeof fetch,
    });
    const id2 = mgr2.start({ sessionId: "s1", filePath: "big.zip" });
    await vi.waitFor(() => {
      expect(resolveWrite).toBeDefined();
    });
    mgr2.cancel(id2);
    resolveWrite();
    await Promise.resolve();
    expect(fetchAborted).toBe(true);
    expect(cancelAbortMock).toHaveBeenCalledTimes(1);
    expect(cancelAbortMock).toHaveBeenCalledWith({ id: id2 });
    expect(mgr2.getSnapshot().items.find((i) => i.id === id2)?.phase).toBe("cancelled");
    mgr2.dispose();

    // 3. writeChunk failure calls bridge.abort once and marks item failed (never fake success).
    const failAbortMock = vi.fn(async () => undefined);
    const failBridge: MobileDownloadBridge = {
      version: 1,
      platform: "android",
      begin: vi.fn(async () => undefined),
      writeChunk: vi.fn(async () => {
        throw new Error("disk full");
      }),
      finish: vi.fn(async () => ({ destination: "downloads" as const })),
      open: vi.fn(async () => undefined),
      abort: failAbortMock,
    };
    const mgr3 = new WorkspaceDownloadManager({
      desktopBridge: null,
      mobileBridge: failBridge,
      fetchImpl: vi.fn(async () =>
        makeStreamResponse([new Uint8Array([1, 2, 3])]),
      ) as unknown as typeof fetch,
    });
    const id3 = mgr3.start({ sessionId: "s1", filePath: "report.pdf" });
    await vi.waitFor(() => {
      expect(mgr3.getSnapshot().items.find((i) => i.id === id3)?.phase).toBe("failed");
    });
    expect(failAbortMock).toHaveBeenCalledTimes(1);
    expect(mgr3.getSnapshot().items.find((i) => i.id === id3)?.errorCode).toBe("native");
    expect(mgr3.getSnapshot().items.find((i) => i.id === id3)?.errorDetail).toBe("disk full");
    mgr3.dispose();
  });

  test("saveBlob and startUrlDownload route through mobile bridge and unified dispatch", async () => {
    const beginMock = vi.fn(async () => undefined);
    const writeChunkMock = vi.fn(async () => undefined);
    const finishMock = vi.fn(async () => ({ destination: "share_sheet" as const, canOpen: true }));
    const mobileBridge: MobileDownloadBridge = {
      version: 1,
      platform: "ios",
      begin: beginMock,
      writeChunk: writeChunkMock,
      finish: finishMock,
      open: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    };

    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      mobileBridge,
      fetchImpl: vi.fn(
        async () => new Response(new Uint8Array([7, 8, 9]), { status: 200 }),
      ) as unknown as typeof fetch,
    });

    // Register unified hooks just like `ui-codexhost` apply(ctx).
    const fakeWin = {} as Window;
    const unregBlob = registerUnifiedBlobDownloadHandler(async ({ blob, fileName, mimeType }) => {
      await mgr.saveBlob({ blob, fileName, mimeType });
    }, fakeWin);
    const unregActive = setActiveWorkspaceDownloads(mgr);

    try {
      const pngBlob = new Blob([new Uint8Array(MOBILE_DOWNLOAD_CHUNK_BYTES + 10)], {
        type: "image/png",
      });
      await saveExportedBlob(
        { blob: pngBlob, fileName: "mermaid-diagram.png", mimeType: "image/png" },
        { targetWindow: fakeWin },
      );

      expect(beginMock).toHaveBeenCalledTimes(1);
      expect(writeChunkMock).toHaveBeenCalledTimes(2);
      expect(finishMock).toHaveBeenCalledTimes(1);
      expect(mgr.getSnapshot().items[0]?.fileName).toBe("mermaid-diagram.png");
      expect(mgr.getSnapshot().items[0]?.phase).toBe("completed");
      expect(mgr.getSnapshot().items[0]?.destination).toBe("share_sheet");

      const settled = await startUnifiedUrlDownload({
        url: "/api/group-attachments/att-1?name=spec.pdf",
        fileName: "spec.pdf",
      });
      expect(settled?.phase).toBe("completed");
      expect(settled?.fileName).toBe("spec.pdf");
    } finally {
      unregBlob();
      unregActive();
      mgr.dispose();
    }
  });

  test("ordinary iOS Safari avoids silent async a.click() failures for direct and Relay v2 downloads", async () => {
    const handedOff: Array<{ url: string; name: string }> = [];
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const saveBlobSpy = vi.fn();

    // 1. Direct HTTP on ordinary iOS Safari triggers synchronous native handoff inside tap gesture.
    const directMgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      mobileBridge: null,
      isIosPwa: () => false,
      isIosBrowser: () => true,
      isMobileBrowser: () => true,
      isRelayV2Active: () => false,
      isRelayV2NoSw: () => false,
      triggerNativeDownload: (url, name) => handedOff.push({ url, name }),
      saveBlob: saveBlobSpy,
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    const directId = directMgr.start({ sessionId: "s1", filePath: "docs/guide.pdf" });
    expect(handedOff).toEqual([
      { url: "/api/workspace-file/download?sessionId=s1&path=docs%2Fguide.pdf", name: "guide.pdf" },
    ]);
    expect(directMgr.getSnapshot().items.find((i) => i.id === directId)?.phase).toBe("handed_off");
    expect(directMgr.getSnapshot().items.find((i) => i.id === directId)?.mobilePlatform).toBe(
      "ios",
    );
    directMgr.dispose();

    // 2. Relay v2 No-SW on ordinary iOS Safari transitions to ready_action instead of fake-completed a.click().
    const noSwMgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      mobileBridge: null,
      isIosPwa: () => false,
      isIosBrowser: () => true,
      isMobileBrowser: () => true,
      isRelayV2Active: () => true,
      isRelayV2NoSw: () => true,
      canShareFile: () => false,
      shareFile: vi.fn(async () => undefined),
      saveBlob: saveBlobSpy,
      createObjectUrl: () => {
        const url = `blob:ios-ready/${createdUrls.length + 1}`;
        createdUrls.push(url);
        return url;
      },
      revokeObjectUrl: (url) => revokedUrls.push(url),
      fetchImpl: vi.fn(
        async () => new Response(new Uint8Array([1, 2, 3]), { status: 200 }),
      ) as unknown as typeof fetch,
    });

    const id = noSwMgr.start({ sessionId: "s1", filePath: "archive.tar.gz" });
    await vi.waitFor(() => {
      expect(noSwMgr.getSnapshot().items.find((i) => i.id === id)?.phase).toBe("ready_action");
    });
    expect(saveBlobSpy).not.toHaveBeenCalled();
    expect(noSwMgr.getSnapshot().items.find((i) => i.id === id)?.iosReady).toEqual({
      kind: "download",
      url: "blob:ios-ready/1",
      name: "archive.tar.gz",
    });

    // Dismissing revokes the held ready_action object URL cleanly.
    noSwMgr.dismiss(id);
    expect(revokedUrls).toEqual(["blob:ios-ready/1"]);
    noSwMgr.dispose();
  });

  test("DownloadTray formats clear destination guidance and longer mobile auto-hide delay", () => {
    const makeT = (dict: Record<ImportLocaleKey, string>) => {
      return ((key: ImportLocaleKey, params?: Record<string, string>) => {
        let out = dict[key];
        if (params) {
          for (const [k, v] of Object.entries(params)) {
            out = out.replaceAll(`{${k}}`, v);
          }
        }
        return out;
      }) as Parameters<typeof itemSubtitle>[1];
    };
    const tZh = makeT(zh);
    const tEn = makeT(en);

    const base: DownloadItem = {
      id: "1",
      key: "k",
      sessionId: "s1",
      filePath: "a.pdf",
      fileName: "a.pdf",
      isRemote: false,
      transport: "mobile-shell",
      phase: "completed",
      downloadedBytes: 2048,
      totalBytes: 2048,
      speedBytesPerSec: null,
      etaSeconds: null,
      canReveal: false,
      startedAt: 1,
      highlightSeq: 0,
    };

    expect(
      itemSubtitle({ ...base, mobilePlatform: "android", destination: "downloads" }, tZh),
    ).toBe("已保存到系统「下载」· 2.0 KB");
    expect(itemSubtitle({ ...base, mobilePlatform: "ios", destination: "share_sheet" }, tZh)).toBe(
      "已准备好保存或分享 · 2.0 KB",
    );
    expect(
      itemSubtitle(
        { ...base, transport: "browser-native", phase: "handed_off", mobilePlatform: "ios" },
        tZh,
      ),
    ).toBe("已交由浏览器下载 · 可在「文件 → 下载项」查看");
    expect(
      itemSubtitle(
        { ...base, transport: "browser", phase: "completed", mobilePlatform: "android" },
        tEn,
      ),
    ).toBe("Downloaded · Check system Downloads · 2.0 KB");
    expect(
      itemSubtitle(
        {
          ...base,
          transport: "browser",
          phase: "ready_action",
          mobilePlatform: "ios",
          iosReady: { kind: "download", url: "blob:1", name: "a.pdf" },
        },
        tZh,
      ),
    ).toBe("点击下方按钮保存到「文件 → 下载项」");

    expect(resolveDownloadTrayAutoHideMs({ isDesktopShell: false, isMobileClient: true })).toBe(
      MOBILE_AUTO_HIDE_MS,
    );
    expect(MOBILE_AUTO_HIDE_MS).toBeGreaterThanOrEqual(12000);
    expect(resolveDownloadTrayAutoHideMs({ isDesktopShell: true, isMobileClient: false })).toBe(
      DESKTOP_AUTO_HIDE_MS,
    );
    expect(resolveDownloadTrayAutoHideMs({ isDesktopShell: false, isMobileClient: false })).toBe(
      WEB_AUTO_HIDE_MS,
    );
  });

  test("maps sidebar browser started -> completed / failed lifecycle onto one unified tray item", async () => {
    const saved: Array<{ size: number; name: string }> = [];
    const fetchSpy = vi.fn(async () =>
      makeStreamResponse([new TextEncoder().encode("browser payload")], {
        "content-length": "15",
        "content-disposition": 'attachment; filename="sample-report.txt"',
      }),
    );

    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      mobileBridge: null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      isIosPwa: () => false,
      isIosBrowser: () => false,
      isMobileBrowser: () => false,
      saveBlob: (blob, name) => saved.push({ size: blob.size, name }),
      triggerNativeDownload: vi.fn(),
    });

    const dlId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const url = `/api/sidebar-browser/downloads/${dlId}`;
    const startedItemId = mgr.handleSidebarBrowserDownloadEvent({
      downloadId: dlId,
      tabId: "session-1:tab-1",
      fileName: "sample-report.txt",
      state: "started",
      url,
    });
    expect(startedItemId).toBeDefined();
    expect(mgr.getSnapshot().items).toHaveLength(1);
    expect(mgr.getSnapshot().items[0]?.phase).toBe("connecting");

    const completedItemId = mgr.handleSidebarBrowserDownloadEvent({
      downloadId: dlId,
      tabId: "session-1:tab-1",
      fileName: "sample-report.txt",
      state: "completed",
      url,
      sizeBytes: 15,
    });
    expect(completedItemId).toBe(startedItemId);
    const settled = await mgr.whenSettled(startedItemId!);
    expect(mgr.getSnapshot().items).toHaveLength(1);
    expect(settled?.phase).toBe("completed");
    expect(saved).toEqual([{ size: 15, name: "sample-report.txt" }]);

    // Host failure transitions the same tray item to failed with clear detail and no retry sourceUrl.
    const failDlId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const failUrl = `/api/sidebar-browser/downloads/${failDlId}`;
    const failItemId = mgr.handleSidebarBrowserDownloadEvent({
      downloadId: failDlId,
      tabId: "session-1:tab-1",
      fileName: "too-large.bin",
      state: "started",
      url: failUrl,
    });
    mgr.handleSidebarBrowserDownloadEvent({
      downloadId: failDlId,
      tabId: "session-1:tab-1",
      fileName: "too-large.bin",
      state: "failed",
      url: failUrl,
      error: "File exceeds the 100 MB download limit.",
    });
    const failedItem = mgr.getSnapshot().items.find((entry) => entry.id === failItemId);
    expect(failedItem?.phase).toBe("failed");
    expect(failedItem?.errorDetail).toBe("File exceeds the 100 MB download limit.");
    expect(failedItem?.sourceUrl).toBeUndefined();

    // Cancelling while host is preparing suppresses subsequent completed fetch.
    const cancelDlId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const cancelItemId = mgr.handleSidebarBrowserDownloadEvent({
      downloadId: cancelDlId,
      tabId: "session-1:tab-1",
      fileName: "slow.zip",
      state: "started",
      url: `/api/sidebar-browser/downloads/${cancelDlId}`,
    });
    mgr.cancel(cancelItemId!);
    mgr.handleSidebarBrowserDownloadEvent({
      downloadId: cancelDlId,
      tabId: "session-1:tab-1",
      fileName: "slow.zip",
      state: "completed",
      url: `/api/sidebar-browser/downloads/${cancelDlId}`,
      sizeBytes: 100,
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(mgr.getSnapshot().items.find((entry) => entry.id === cancelItemId)?.phase).toBe(
      "cancelled",
    );

    mgr.dispose();
  });

  test("ignores completed/failed sidebar browser events after clearFinished or dismiss of cancelled item", async () => {
    const fetchSpy = vi.fn(async () => makeStreamResponse([new Uint8Array([1, 2, 3])]));
    const mgr = new WorkspaceDownloadManager({
      desktopBridge: null,
      mobileBridge: null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
      isIosPwa: () => false,
      isIosBrowser: () => false,
      isMobileBrowser: () => false,
      saveBlob: vi.fn(),
      triggerNativeDownload: vi.fn(),
    });

    // 1. cancel -> clearFinished (auto-hide) -> completed / failed must not revive or fetch.
    const clearDlId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const clearUrl = `/api/sidebar-browser/downloads/${clearDlId}`;
    const clearItemId = mgr.handleSidebarBrowserDownloadEvent({
      downloadId: clearDlId,
      tabId: "session-1:tab-1",
      fileName: "cancelled-cleared.zip",
      state: "started",
      url: clearUrl,
    });
    mgr.cancel(clearItemId!);
    mgr.clearFinished();
    expect(mgr.getSnapshot().items).toHaveLength(0);

    mgr.handleSidebarBrowserDownloadEvent({
      downloadId: clearDlId,
      tabId: "session-1:tab-1",
      fileName: "cancelled-cleared.zip",
      state: "completed",
      url: clearUrl,
      sizeBytes: 128,
    });
    mgr.handleSidebarBrowserDownloadEvent({
      downloadId: clearDlId,
      tabId: "session-1:tab-1",
      fileName: "cancelled-cleared.zip",
      state: "failed",
      url: clearUrl,
      error: "late failure",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mgr.getSnapshot().items).toHaveLength(0);

    // 2. cancel -> manual dismiss -> completed must not revive or fetch.
    const dismissDlId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const dismissUrl = `/api/sidebar-browser/downloads/${dismissDlId}`;
    const dismissItemId = mgr.handleSidebarBrowserDownloadEvent({
      downloadId: dismissDlId,
      tabId: "session-1:tab-1",
      fileName: "cancelled-dismissed.zip",
      state: "started",
      url: dismissUrl,
    });
    mgr.cancel(dismissItemId!);
    mgr.dismiss(dismissItemId!);
    expect(mgr.getSnapshot().items).toHaveLength(0);

    mgr.handleSidebarBrowserDownloadEvent({
      downloadId: dismissDlId,
      tabId: "session-1:tab-1",
      fileName: "cancelled-dismissed.zip",
      state: "completed",
      url: dismissUrl,
      sizeBytes: 256,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mgr.getSnapshot().items).toHaveLength(0);

    // 3. dismiss directly while connecting -> completed must not revive or fetch.
    const activeDismissDlId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const activeDismissUrl = `/api/sidebar-browser/downloads/${activeDismissDlId}`;
    const activeDismissItemId = mgr.handleSidebarBrowserDownloadEvent({
      downloadId: activeDismissDlId,
      tabId: "session-1:tab-1",
      fileName: "active-dismissed.zip",
      state: "started",
      url: activeDismissUrl,
    });
    mgr.dismiss(activeDismissItemId!);
    mgr.handleSidebarBrowserDownloadEvent({
      downloadId: activeDismissDlId,
      tabId: "session-1:tab-1",
      fileName: "active-dismissed.zip",
      state: "completed",
      url: activeDismissUrl,
      sizeBytes: 64,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mgr.getSnapshot().items).toHaveLength(0);

    // 4. Suppressed set is bounded to 256 entries (FIFO eviction).
    const firstId = "00000000-0000-4000-8000-000000000000";
    for (let i = 0; i < 257; i++) {
      const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
      const itemId = mgr.handleSidebarBrowserDownloadEvent({
        downloadId: id,
        tabId: "session-1:tab-1",
        fileName: `f-${i}.bin`,
        state: "started",
        url: `/api/sidebar-browser/downloads/${id}`,
      });
      mgr.cancel(itemId!);
      mgr.clearFinished();
    }
    const lastId = `00000000-0000-4000-8000-${String(256).padStart(12, "0")}`;
    mgr.handleSidebarBrowserDownloadEvent({
      downloadId: lastId,
      tabId: "session-1:tab-1",
      fileName: "f-256.bin",
      state: "completed",
      url: `/api/sidebar-browser/downloads/${lastId}`,
      sizeBytes: 3,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const evictedItemId = mgr.handleSidebarBrowserDownloadEvent({
      downloadId: firstId,
      tabId: "session-1:tab-1",
      fileName: "f-0.bin",
      state: "completed",
      url: `/api/sidebar-browser/downloads/${firstId}`,
      sizeBytes: 3,
    });
    await mgr.whenSettled(evictedItemId!);
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    mgr.dispose();
  });
});
