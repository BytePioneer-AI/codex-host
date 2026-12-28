import { TextLayer, type PDFPageProxy, type PageViewport } from "pdfjs-dist";
import { JSDOM } from "jsdom";
import { describe, expect, it, vi } from "vitest";
import {
  MAX_PDF_PAGE_RASTER_PIXELS,
  renderPdfPage,
  type PdfDocument,
  type PdfTextTask,
} from "../src/client/pdf/document.ts";
import { pdfTextRenderer, scheduleOffscreenTextReclaim } from "../src/client/pdf/text.ts";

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

function makeFakePage(options: {
  width: number;
  height: number;
  textItems?: readonly string[];
  renderPromise?: Promise<void>;
  onRenderCancel?: () => void;
}) {
  const cleanup = vi.fn();
  const render = vi.fn(() => ({
    promise: options.renderPromise ?? Promise.resolve(),
    cancel: vi.fn(() => {
      options.onRenderCancel?.();
    }),
  }));
  const streamTextContent = vi.fn(() => {
    const items = (options.textItems ?? ["Sample"]).map((str, index) => ({
      str,
      dir: "ltr",
      width: 50,
      height: 12,
      transform: [12, 0, 0, 12, 10, 100 - index * 16],
      fontName: "g_d0_f1",
      hasEOL: true,
    }));
    return new ReadableStream({
      start(controller) {
        controller.enqueue({
          items,
          styles: {
            g_d0_f1: {
              fontFamily: "sans-serif",
              ascent: 0.8,
              descent: -0.2,
              vertical: false,
            },
          },
          lang: "en",
        });
        controller.close();
      },
    });
  });
  const page = {
    getViewport: vi.fn(({ scale }: { scale: number }) => ({
      width: options.width,
      height: options.height,
      scale,
      userUnit: 1,
      rotation: 0,
      rawDims: { pageWidth: options.width, pageHeight: options.height, pageX: 0, pageY: 0 },
      transform: [scale, 0, 0, -scale, 0, options.height],
    })),
    render,
    streamTextContent,
    cleanup,
  } as unknown as PDFPageProxy;
  return { page, render, streamTextContent, cleanup };
}

function installMockCanvasTextMetrics(dom: JSDOM): void {
  const proto = dom.window.HTMLCanvasElement.prototype as unknown as {
    getContext: (...args: unknown[]) => unknown;
  };
  proto.getContext = function (this: HTMLCanvasElement) {
    return {
      canvas: this,
      font: "",
      measureText: (text: string) => ({
        width: text.length * 7,
        fontBoundingBoxAscent: 10,
        fontBoundingBoxDescent: 2,
      }),
    };
  };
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

describe("PDF text-layer selection, offscreen reclamation, and cancellation", () => {
  async function mountPdfPages(
    pageTexts: ReadonlyArray<readonly string[]>,
    options: { userAgent?: string } = {},
  ) {
    const dom = new JSDOM(
      `<!doctype html><html><body>
        <div id="composer" contenteditable="true">Hello world</div>
        <section data-pdf-preview></section>
      </body></html>`,
      {
        pretendToBeVisual: true,
        userAgent: options.userAgent ?? "Mozilla/5.0 Chrome/148.0.0.0 Safari/537.36",
      },
    );
    installMockCanvasTextMetrics(dom);
    const prevDocument = globalThis.document;
    const prevWindow = globalThis.window;
    const prevNode = globalThis.Node;
    const prevResizeObserver = globalThis.ResizeObserver;

    const observedHosts = new Set<Element>();
    class FakeResizeObserver {
      private readonly cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) {
        this.cb = cb;
      }
      observe(target: Element): void {
        observedHosts.add(target);
      }
      unobserve(target: Element): void {
        observedHosts.delete(target);
      }
      disconnect(): void {
        observedHosts.clear();
      }
      trigger(target: Element, width: number): void {
        this.cb(
          [{ target, contentRect: { width } as DOMRectReadOnly } as ResizeObserverEntry],
          this as unknown as ResizeObserver,
        );
      }
    }

    Object.defineProperty(globalThis, "document", {
      value: dom.window.document,
      configurable: true,
    });
    Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true });
    Object.defineProperty(globalThis, "Node", { value: dom.window.Node, configurable: true });
    Object.defineProperty(globalThis, "ResizeObserver", {
      value: FakeResizeObserver,
      configurable: true,
    });

    const doc = dom.window.document;
    const composer = doc.getElementById("composer") as HTMLDivElement;
    const preview = doc.querySelector("[data-pdf-preview]") as HTMLElement;
    const hosts: HTMLDivElement[] = [];
    const tasks: Array<PdfTextTask | undefined> = [];

    for (const items of pageTexts) {
      const host = doc.createElement("div");
      host.setAttribute("data-pdf-text", "");
      host.getBoundingClientRect = () =>
        ({ width: 400, height: 600, top: 0, left: 0, right: 400, bottom: 600 }) as DOMRect;
      preview.append(host);
      const { page } = makeFakePage({ width: 800, height: 1200, textItems: items });
      const viewport = page.getViewport({ scale: 1 }) as PageViewport;
      const task = pdfTextRenderer(host)(page, viewport);
      await task.promise;
      hosts.push(host);
      tasks.push(task);
    }

    const teardown = (): void => {
      for (const task of tasks) task?.cancel();
      TextLayer.cleanup();
      Object.defineProperty(globalThis, "document", { value: prevDocument, configurable: true });
      Object.defineProperty(globalThis, "window", { value: prevWindow, configurable: true });
      Object.defineProperty(globalThis, "Node", { value: prevNode, configurable: true });
      Object.defineProperty(globalThis, "ResizeObserver", {
        value: prevResizeObserver,
        configurable: true,
      });
      dom.window.close();
    };

    return { dom, doc, composer, preview, hosts, tasks, observedHosts, teardown };
  }

  it("causes zero DOM mutations across real rendered PDF text layers while typing in the composer", async () => {
    const env = await mountPdfPages([["Page 1"], ["Page 2"], ["Page 3"], ["Page 4"]]);
    try {
      const mutations: MutationRecord[] = [];
      const observer = new env.dom.window.MutationObserver((records) => {
        mutations.push(...records);
      });
      observer.observe(env.preview, {
        childList: true,
        attributes: true,
        subtree: true,
        characterData: true,
      });
      const intersectsSpy = vi.spyOn(env.dom.window.Range.prototype, "intersectsNode");

      const selection = env.doc.getSelection()!;
      const textNode = env.composer.firstChild!;
      const caret = env.doc.createRange();
      caret.setStart(textNode, 5);
      caret.collapse(true);
      selection.removeAllRanges();
      selection.addRange(caret);

      for (let i = 0; i < 5; i += 1) {
        env.doc.dispatchEvent(new env.dom.window.Event("selectionchange"));
        env.doc.dispatchEvent(new env.dom.window.KeyboardEvent("keyup", { key: "a" }));
      }

      // Non-collapsed selection inside the composer must also leave PDF DOM untouched.
      const highlight = env.doc.createRange();
      highlight.setStart(textNode, 0);
      highlight.setEnd(textNode, 5);
      selection.removeAllRanges();
      selection.addRange(highlight);
      env.doc.dispatchEvent(new env.dom.window.Event("selectionchange"));
      env.doc.dispatchEvent(new env.dom.window.Event("pointerup"));

      mutations.push(...observer.takeRecords());
      observer.disconnect();

      expect(mutations).toEqual([]);
      expect(intersectsSpy).not.toHaveBeenCalled();
    } finally {
      env.teardown();
    }
  });

  it("protects intermediate offscreen pages during cross-page selection and reclaims them once selection clears", async () => {
    const env = await mountPdfPages([["FIRST"], ["MID\u0000 ﬁ"], ["THIRD"], ["LAST"]]);
    try {
      const [host0, host1, host2, host3] = env.hosts as [
        HTMLDivElement,
        HTMLDivElement,
        HTMLDivElement,
        HTMLDivElement,
      ];
      const page0Span = host0.querySelector("span")!;
      const page3Span = host3.querySelector("span")!;

      // Select text on Page 1 first.
      const selection = env.doc.getSelection()!;
      const initial = env.doc.createRange();
      initial.setStart(page0Span.firstChild!, 0);
      initial.setEnd(page0Span.firstChild!, 5);
      selection.removeAllRanges();
      selection.addRange(initial);
      env.doc.dispatchEvent(new env.dom.window.Event("selectionchange"));

      // Scroll past Pages 2 and 3 so they leave the viewport while Page 1 holds an active selection.
      const cancelReclaim1 = scheduleOffscreenTextReclaim(host1, () => {
        env.tasks[1]?.cancel();
        env.tasks[1] = undefined;
      });
      const cancelReclaim2 = scheduleOffscreenTextReclaim(host2, () => {
        env.tasks[2]?.cancel();
        env.tasks[2] = undefined;
      });

      // Intermediate pages MUST stay mounted while selection is active in the preview.
      expect(host1.querySelectorAll(".textLayer")).toHaveLength(1);
      expect(host2.querySelectorAll(".textLayer")).toHaveLength(1);

      // Extend selection across all four pages and copy via page 0's copy handler.
      const fullRange = env.doc.createRange();
      fullRange.setStart(page0Span.firstChild!, 0);
      fullRange.setEnd(page3Span.firstChild!, 4);
      selection.removeAllRanges();
      selection.addRange(fullRange);
      env.doc.dispatchEvent(new env.dom.window.Event("selectionchange"));

      const copied = new Map<string, string>();
      const copyEvent = new env.dom.window.Event("copy", { bubbles: true, cancelable: true });
      Object.defineProperty(copyEvent, "clipboardData", {
        value: { setData: (type: string, value: string) => copied.set(type, value) },
      });
      host0.querySelector(".textLayer")!.dispatchEvent(copyEvent);
      expect(copied.get("text/plain")).toBe("FIRSTMID fiTHIRDLAST");

      // Moving caret back to the composer clears the PDF selection and triggers deferred reclamation.
      const caret = env.doc.createRange();
      caret.setStart(env.composer.firstChild!, 1);
      caret.collapse(true);
      selection.removeAllRanges();
      selection.addRange(caret);
      env.doc.dispatchEvent(new env.dom.window.Event("selectionchange"));

      expect(host1.querySelectorAll(".textLayer")).toHaveLength(0);
      expect(host2.querySelectorAll(".textLayer")).toHaveLength(0);
      cancelReclaim1();
      cancelReclaim2();
    } finally {
      env.teardown();
    }
  });

  it("preserves a mounted text layer and active selection when an in-flight Canvas render is aborted", async () => {
    const env = await mountPdfPages([]);
    try {
      const host = env.doc.createElement("div");
      host.setAttribute("data-pdf-text", "");
      host.getBoundingClientRect = () =>
        ({ width: 400, height: 600, top: 0, left: 0, right: 400, bottom: 600 }) as DOMRect;
      env.preview.append(host);

      const canvasRender = Promise.withResolvers<void>();
      const { page } = makeFakePage({
        width: 800,
        height: 1200,
        textItems: ["Preserved text"],
        renderPromise: canvasRender.promise,
        onRenderCancel: () => canvasRender.reject(new Error("canvas aborted")),
      });
      const pdfDoc: PdfDocument = { numPages: 1, getPage: async () => page };
      const controller = new AbortController();
      let ownedText: PdfTextTask | undefined;
      let mountedResolve!: () => void;
      const mountedReady = new Promise<void>((resolve) => {
        mountedResolve = resolve;
      });

      const rendering = renderPdfPage(
        pdfDoc,
        1,
        makeFakeCanvas(),
        controller.signal,
        1,
        (pdfPage, viewport) =>
          pdfTextRenderer(host, (task) => {
            ownedText = task;
            mountedResolve();
          })(pdfPage, viewport),
      );

      // Wait for text layer to mount while Canvas render is still pending, then select text.
      await mountedReady;
      const span = host.querySelector("span")!;
      const selection = env.doc.getSelection()!;
      const range = env.doc.createRange();
      range.setStart(span.firstChild!, 0);
      range.setEnd(span.firstChild!, span.textContent!.length);
      selection.removeAllRanges();
      selection.addRange(range);

      // Abort the in-flight Canvas render (simulating zoom change or scrolling offscreen mid-render).
      controller.abort();
      await expect(rendering).rejects.toThrow();

      // Mounted text layer and selection must survive intact under page ownership.
      expect(host.querySelectorAll(".textLayer")).toHaveLength(1);
      expect(selection.toString()).toBe("Preserved text");

      ownedText?.cancel();
      expect(host.querySelectorAll(".textLayer")).toHaveLength(0);
    } finally {
      env.teardown();
    }
  });

  it("preserves backward selection anchor direction across keyup on legacy Chromium (<148) and releases observers on cancel", async () => {
    const env = await mountPdfPages([["AAA", "BBB", "CCC"]], {
      userAgent: "Mozilla/5.0 Chrome/130.0.0.0 Safari/537.36",
    });
    try {
      const host = env.hosts[0]!;
      const layer = host.querySelector(".textLayer") as HTMLDivElement;
      const spans = Array.from(layer.querySelectorAll("span"));
      expect(spans.length).toBeGreaterThanOrEqual(3);
      const [spanA, spanB, spanC] = [spans[0]!, spans[1]!, spans[2]!];

      // Start selection on CCC, release key, then extend backward to BBB.
      const selection = env.doc.getSelection()!;
      const initial = env.doc.createRange();
      initial.setStart(spanC.firstChild!, 0);
      initial.setEnd(spanC.firstChild!, 3);
      selection.removeAllRanges();
      selection.addRange(initial);
      env.doc.dispatchEvent(new env.dom.window.Event("selectionchange"));
      env.doc.dispatchEvent(new env.dom.window.KeyboardEvent("keyup", { key: "Shift" }));

      const backward = env.doc.createRange();
      backward.setStart(spanB.firstChild!, 0);
      backward.setEnd(spanC.firstChild!, 3);
      selection.removeAllRanges();
      selection.addRange(backward);
      env.doc.dispatchEvent(new env.dom.window.Event("selectionchange"));

      // With prevRange preserved across keyup, modifyStart === true places endOfContent BEFORE spanB.
      const children = Array.from(layer.children);
      const endIndex = children.findIndex((el) => el.classList.contains("endOfContent"));
      const spanBIndex = children.indexOf(spanB);
      expect(endIndex).toBeGreaterThan(-1);
      expect(spanBIndex).toBeGreaterThan(-1);
      expect(endIndex).toBeLessThan(spanBIndex);
      expect(spanA.textContent).toBe("AAA");

      // Cancelling releases ResizeObserver and removes DOM.
      env.tasks[0]?.cancel();
      env.tasks[0] = undefined;
      expect(host.querySelectorAll(".textLayer")).toHaveLength(0);
      expect(env.observedHosts.size).toBe(0);
    } finally {
      env.teardown();
    }
  });
});
