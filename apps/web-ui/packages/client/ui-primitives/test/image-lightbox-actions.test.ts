// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import {
  LightboxActionCancelledError,
  LightboxImageActionError,
  copyOriginalImageToClipboard,
  decodeDataUrlToBlob,
  downloadOriginalImage,
  registerUnifiedBlobDownloadHandler,
  resolveOriginalImageFileName,
  saveExportedBlob,
  type MobileDownloadBridge,
} from "../src/index.ts";

class FakeClipboardItem {
  readonly types: readonly string[];
  readonly data: Readonly<Record<string, Blob | Promise<Blob>>>;
  constructor(items: Record<string, Blob | Promise<Blob>>) {
    this.data = items;
    this.types = Object.keys(items);
  }
  async getType(type: string): Promise<Blob> {
    const entry = this.data[type];
    if (entry === undefined) throw new Error(`Missing type ${type}`);
    return await entry;
  }
}

describe("lightbox-image-actions helpers", () => {
  it("resolves original filenames preserving original extensions, Content-Disposition, and MIME fallback", () => {
    expect(
      resolveOriginalImageFileName({
        fileName: "vacation/photo.jpg",
        mimeType: "image/jpeg",
      }),
    ).toBe("photo.jpg");
    expect(
      resolveOriginalImageFileName({
        alt: "Architecture Diagram",
        mimeType: "image/webp",
      }),
    ).toBe("Architecture Diagram.webp");
    expect(
      resolveOriginalImageFileName({
        url: "http://127.0.0.1:4400/api/file?path=%2Ftmp%2Fcapture.gif",
        mimeType: "image/gif",
      }),
    ).toBe("capture.gif");
    expect(
      resolveOriginalImageFileName({
        contentDisposition: `attachment; filename*=UTF-8''%E6%88%AA%E5%9B%BE.png`,
        mimeType: "image/png",
      }),
    ).toBe("截图.png");
    expect(resolveOriginalImageFileName({ fileName: "   ", alt: "", mimeType: "" })).toBe(
      "image.png",
    );
  });

  it("decodes base64 and URL-encoded data URLs cleanly", async () => {
    const pngBlob = decodeDataUrlToBlob("data:image/png;base64,iVBORw0KGgo=");
    expect(pngBlob.type).toBe("image/png");
    expect(pngBlob.size).toBeGreaterThan(0);

    const svgBlob = decodeDataUrlToBlob("data:image/svg+xml,%3Csvg%3E%3C/svg%3E");
    expect(svgBlob.type).toBe("image/svg+xml");
    expect(await svgBlob.text()).toBe("<svg></svg>");
  });

  it("copies PNG directly, converts non-PNG via converter, and classifies clipboard/source errors", async () => {
    const writtenBlobs: Blob[] = [];
    const writeSpy = vi.fn(async (items: FakeClipboardItem[]) => {
      writtenBlobs.push(await items[0]!.getType("image/png"));
    });
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);
    const originalClipboard = navigator.clipboard;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: writeSpy },
    });

    try {
      // 1. PNG passes straight through without conversion.
      const converter = vi.fn(async (blob: Blob) => blob);
      await copyOriginalImageToClipboard({
        currentSrc: "data:image/png;base64,iVBORw0KGgo=",
        originalReady: true,
        signal: new AbortController().signal,
        convertToPng: converter,
      });
      expect(writeSpy).toHaveBeenCalledTimes(1);
      expect(writtenBlobs[0]?.type).toBe("image/png");

      // 2. JPEG invokes convertToPng and writes the resulting PNG to clipboard.
      const convertedPng = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" });
      const jpegConverter = vi.fn(async () => convertedPng);
      await copyOriginalImageToClipboard({
        currentSrc: "data:image/jpeg;base64,/9j/4AAQ",
        originalReady: true,
        signal: new AbortController().signal,
        convertToPng: jpegConverter,
      });
      expect(jpegConverter).toHaveBeenCalledTimes(1);
      expect(writtenBlobs[1]).toBe(convertedPng);

      // 3. Permission denial surfaces as clipboard-denied.
      writeSpy.mockRejectedValue(new DOMException("Clipboard blocked", "NotAllowedError"));
      await expect(
        copyOriginalImageToClipboard({
          currentSrc: "data:image/png;base64,iVBORw0KGgo=",
          originalReady: true,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ kind: "clipboard-denied" });

      // 4. Original load failure takes precedence over clipboard failure.
      await expect(
        copyOriginalImageToClipboard({
          currentSrc: "",
          originalReady: false,
          ensureOriginalReady: async () => null,
          signal: new AbortController().signal,
        }),
      ).rejects.toMatchObject({ kind: "original-load-failed" });

      // 5. Missing clipboard API surfaces as clipboard-unsupported.
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      await expect(
        copyOriginalImageToClipboard({
          currentSrc: "data:image/png;base64,iVBORw0KGgo=",
          originalReady: true,
          signal: new AbortController().signal,
        }),
      ).rejects.toBeInstanceOf(LightboxImageActionError);
    } finally {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: originalClipboard,
      });
      vi.unstubAllGlobals();
    }
  });

  it("reports saved, cancelled, and pending_user_action outcomes across download channels while keeping void handlers compatible", async () => {
    const signal = new AbortController().signal;

    // 1. Existing void unified handlers default cleanly to "saved".
    const legacySaved: string[] = [];
    const unregLegacy = registerUnifiedBlobDownloadHandler(async ({ fileName }) => {
      legacySaved.push(fileName);
    });
    try {
      const legacyResult = await downloadOriginalImage({
        currentSrc: "data:image/png;base64,iVBORw0KGgo=",
        originalReady: true,
        fileName: "legacy.png",
        signal,
      });
      expect(legacyResult.outcome).toBe("saved");
      expect(legacySaved).toEqual(["legacy.png"]);
    } finally {
      unregLegacy();
    }

    // 2. Unified handlers reporting "cancelled" or "pending_user_action" propagate through downloadOriginalImage.
    for (const expected of ["cancelled", "pending_user_action", "saved"] as const) {
      const unreg = registerUnifiedBlobDownloadHandler(async () => expected);
      try {
        const res = await downloadOriginalImage({
          currentSrc: "data:image/png;base64,iVBORw0KGgo=",
          originalReady: true,
          fileName: "photo.png",
          signal,
        });
        expect(res.outcome).toBe(expected);
      } finally {
        unreg();
      }
    }

    // 3. Standalone iOS Web Share AbortError reports "cancelled" without triggering anchor download.
    const originalUserAgent = navigator.userAgent;
    const originalCanShare = navigator.canShare;
    const originalShare = navigator.share;
    const createObjectUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:fallback-1");
    const revokeObjectUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    Object.defineProperty(navigator, "userAgent", {
      configurable: true,
      value: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15",
    });
    Object.defineProperty(navigator, "canShare", {
      configurable: true,
      value: vi.fn(() => true),
    });
    const shareMock = vi
      .fn<NonNullable<Navigator["share"]>>()
      .mockRejectedValueOnce(new DOMException("User cancelled share", "AbortError"))
      .mockRejectedValueOnce(new DOMException("User activation expired", "NotAllowedError"))
      .mockResolvedValueOnce(undefined);
    Object.defineProperty(navigator, "share", {
      configurable: true,
      value: shareMock,
    });

    try {
      const cancelledRes = await downloadOriginalImage({
        currentSrc: "data:image/png;base64,iVBORw0KGgo=",
        originalReady: true,
        fileName: "ios-shot.png",
        signal,
      });
      expect(cancelledRes.outcome).toBe("cancelled");
      expect(clickSpy).not.toHaveBeenCalled();

      // Standalone iOS Safari NotAllowedError keeps browser anchor fallback running,
      // but reports "pending_user_action" so lightbox does not falsely announce "saved".
      const notAllowedRes = await downloadOriginalImage({
        currentSrc: "data:image/png;base64,iVBORw0KGgo=",
        originalReady: true,
        fileName: "ios-fallback.png",
        signal,
      });
      expect(notAllowedRes.outcome).toBe("pending_user_action");
      expect(createObjectUrlSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);

      const sharedRes = await saveExportedBlob({
        blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
        fileName: "ios-shot.png",
        mimeType: "image/png",
      });
      expect(sharedRes).toBe("saved");
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      clickSpy.mockRestore();
      createObjectUrlSpy.mockRestore();
      revokeObjectUrlSpy.mockRestore();
      Object.defineProperty(navigator, "userAgent", {
        configurable: true,
        value: originalUserAgent,
      });
      Object.defineProperty(navigator, "canShare", {
        configurable: true,
        value: originalCanShare,
      });
      Object.defineProperty(navigator, "share", {
        configurable: true,
        value: originalShare,
      });
    }

    // 4. Standalone native mobile bridge maps iOS share_sheet to "pending_user_action",
    // keeps Android downloads as "saved", and forwards AbortSignal to abort in-flight streaming.
    const makeBridge = (
      platform: "ios" | "android",
      finishResult: { destination?: "downloads" | "share_sheet"; savedPath?: string },
      writeChunkImpl?: () => Promise<void>,
    ): MobileDownloadBridge & { readonly abort: ReturnType<typeof vi.fn> } => ({
      version: 1,
      platform,
      begin: vi.fn(async () => undefined),
      writeChunk: vi.fn(writeChunkImpl ?? (async () => undefined)),
      finish: vi.fn(async () => finishResult),
      open: vi.fn(async () => undefined),
      abort: vi.fn(async () => undefined),
    });

    const iosBridge = makeBridge("ios", { destination: "share_sheet" });
    const iosWin = { __codexhostMobileDownloads: iosBridge } as unknown as Window;
    const iosDirectOutcome = await saveExportedBlob(
      {
        blob: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
        fileName: "native-ios.png",
        mimeType: "image/png",
      },
      { targetWindow: iosWin },
    );
    expect(iosDirectOutcome).toBe("pending_user_action");

    const androidBridge = makeBridge("android", {
      destination: "downloads",
      savedPath: "/storage/emulated/0/Download/native-android.png",
    });
    const androidWin = { __codexhostMobileDownloads: androidBridge } as unknown as Window;
    const androidDirectOutcome = await saveExportedBlob(
      {
        blob: new Blob([new Uint8Array([4, 5, 6])], { type: "image/png" }),
        fileName: "native-android.png",
        mimeType: "image/png",
      },
      { targetWindow: androidWin },
    );
    expect(androidDirectOutcome).toBe("saved");

    // Aborting mid-stream on standalone mobile bridge forwards AbortSignal into streamBlobToMobileBridge.
    const bridgeAbortController = new AbortController();
    const abortingBridge = makeBridge("ios", { destination: "share_sheet" }, async () => {
      bridgeAbortController.abort();
    });
    const abortingWin = { __codexhostMobileDownloads: abortingBridge } as unknown as Window;
    const abortedBridgeOutcome = await saveExportedBlob(
      {
        blob: new Blob([new Uint8Array([7, 8, 9])], { type: "image/png" }),
        fileName: "aborted-ios.png",
        mimeType: "image/png",
        signal: bridgeAbortController.signal,
      },
      { targetWindow: abortingWin },
    );
    expect(abortedBridgeOutcome).toBe("cancelled");
    expect(abortingBridge.abort).toHaveBeenCalledTimes(1);
    expect(abortingBridge.finish).not.toHaveBeenCalled();

    // 5. Aborting during an async unified save propagates AbortSignal so a cancelled download never runs post-load save.
    const controller = new AbortController();
    let releaseHandler!: () => void;
    let receivedSignal: AbortSignal | undefined;
    let savedAfterLoad = false;
    const unregAbortable = registerUnifiedBlobDownloadHandler(async ({ signal: reqSignal }) => {
      receivedSignal = reqSignal;
      await new Promise<void>((resolve) => {
        releaseHandler = resolve;
      });
      if (reqSignal?.aborted) return "cancelled";
      savedAfterLoad = true;
      return "saved";
    });
    try {
      const pendingDownload = downloadOriginalImage({
        currentSrc: "data:image/png;base64,iVBORw0KGgo=",
        originalReady: true,
        fileName: "cancelled-slide.png",
        signal: controller.signal,
      });
      await Promise.resolve();
      expect(receivedSignal).toBe(controller.signal);
      controller.abort();
      await expect(pendingDownload).rejects.toBeInstanceOf(LightboxActionCancelledError);
      releaseHandler();
      await Promise.resolve();
      expect(savedAfterLoad).toBe(false);
    } finally {
      unregAbortable();
    }
  });
});
