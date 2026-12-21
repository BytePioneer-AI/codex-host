import { describe, expect, test, vi } from "vitest";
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
  type NativeDownloadEvent,
  type ShellDownloadBridge,
} from "../src/client/workspace-downloads.ts";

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
});
