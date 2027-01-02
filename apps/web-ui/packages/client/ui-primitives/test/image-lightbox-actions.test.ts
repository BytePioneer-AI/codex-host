// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest";
import {
  LightboxImageActionError,
  copyOriginalImageToClipboard,
  decodeDataUrlToBlob,
  resolveOriginalImageFileName,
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
});
