import type { PDFPageProxy, PageViewport } from "pdfjs-dist";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_PDF_PAGE_RASTER_PIXELS,
  renderPdfPage,
  type PdfDocument,
} from "../src/client/pdf/document.ts";

function makeFakeCanvas(): HTMLCanvasElement {
  const properties = new Map<string, string>();
  return {
    width: 0,
    height: 0,
    style: {
      setProperty(name: string, value: string) {
        properties.set(name, value);
      },
      getPropertyValue(name: string) {
        return properties.get(name) ?? "";
      },
    },
    getContext: () => ({}),
  } as unknown as HTMLCanvasElement;
}

function makeFakePage(options: { width: number; height: number }) {
  const cleanup = vi.fn();
  const render = vi.fn(() => ({
    promise: Promise.resolve(),
    cancel: vi.fn(),
  }));
  const page = {
    getViewport: vi.fn(({ scale }: { scale: number }) => ({
      width: options.width,
      height: options.height,
      scale,
      userUnit: 1,
    })),
    render,
    cleanup,
  } as unknown as PDFPageProxy;
  return { page, render, cleanup };
}

describe("renderPdfPage raster pixel cap", () => {
  it("presents the bitmap before a slow text layer finishes", async () => {
    const { page } = makeFakePage({ width: 816, height: 1056 });
    const doc: PdfDocument = { numPages: 1, getPage: async () => page };
    const text = Promise.withResolvers<void>();
    const ready = vi.fn();
    const rendering = renderPdfPage(
      doc,
      1,
      makeFakeCanvas(),
      new AbortController().signal,
      1,
      () => ({ promise: text.promise, cancel: vi.fn() }),
      ready,
    );
    await vi.waitFor(() => expect(ready).toHaveBeenCalledWith({ width: 816, height: 1056 }));
    text.resolve();
    await rendering;
  });

  it("caps raster allocation at 8_388_608 pixels while keeping CSS display dimensions unchanged", async () => {
    const { page, render, cleanup } = makeFakePage({ width: 1600, height: 2000 });
    const doc: PdfDocument = {
      numPages: 1,
      getPage: vi.fn(async () => page),
    };
    const canvas = makeFakeCanvas();
    const signal = new AbortController().signal;

    // 1600 * 2000 * 2^2 = 12_800_000 exceeds the 8_388_608 raster pixel cap.
    const size = await renderPdfPage(doc, 1, canvas, signal, 2);

    const expectedRatio = Math.sqrt(MAX_PDF_PAGE_RASTER_PIXELS / (1600 * 2000));
    expect(MAX_PDF_PAGE_RASTER_PIXELS).toBe(8_388_608);
    expect(canvas.width).toBe(Math.floor(1600 * expectedRatio));
    expect(canvas.height).toBe(Math.floor(2000 * expectedRatio));
    expect(canvas.width * canvas.height).toBeLessThanOrEqual(8_388_608);
    expect(size).toEqual({ width: 1600, height: 2000 });
    expect(canvas.style.getPropertyValue("--pdf-page-width")).toBe("1600px");
    expect(canvas.style.getPropertyValue("--pdf-page-height")).toBe("2000px");
    expect(render).toHaveBeenCalledWith(
      expect.objectContaining({
        transform: [expectedRatio, 0, 0, expectedRatio, 0, 0],
      }),
    );
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it("preserves full pixelRatio when raster size is within the 8_388_608 pixel budget", async () => {
    const { page } = makeFakePage({ width: 816, height: 1056 });
    const doc: PdfDocument = {
      numPages: 1,
      getPage: vi.fn(async () => page),
    };
    const canvas = makeFakeCanvas();

    const size = await renderPdfPage(doc, 1, canvas, new AbortController().signal, 2);

    expect(canvas.width).toBe(1632);
    expect(canvas.height).toBe(2112);
    expect(size).toEqual({ width: 816, height: 1056 });
  });
});
