// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ANNOTATED_IMAGE_INSERT_EVENT,
  DEFAULT_IMAGE_ANNOTATOR_LABELS,
  ImageLightbox,
  PortalContainerProvider,
  buildAnnotatedFilename,
  constrainDragPoint,
  interpolateMosaicPoints,
  nextAnnotationNumber,
  resolveImageAnnotatorLabels,
  routeAnnotatedFileToComposer,
  scaleAnnotationItem,
  scaleStrokeWidth,
  type AnnotatedImageInsertDetail,
} from "../src/index.ts";
import { layoutTextAnnotation } from "../src/image-annotator-core.ts";
import {
  exportCompositePng,
  isPreOptimizedImageFile,
  markPreOptimizedImageFile,
  resolveAnnotatorExportDimensions,
  resolveComposerAnnotatorDimensions,
} from "../src/image-annotator-export.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MockResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

describe("image-annotator core helpers", () => {
  it("preserves native resolution for tall screenshots within the pixel budget and caps oversized photos", () => {
    expect(resolveAnnotatorExportDimensions(1200, 9600)).toEqual({
      width: 1200,
      height: 9600,
      scale: 1,
    });
    expect(resolveAnnotatorExportDimensions(6000, 4000)).toEqual({
      width: 4096,
      height: 2731,
      scale: 4096 / 6000,
    });
    expect(resolveAnnotatorExportDimensions(500, 20000)).toEqual({
      width: 102,
      height: 4096,
      scale: 4096 / 20000,
    });
    expect(resolveAnnotatorExportDimensions(1200, 9600, 2048)).toEqual({
      width: 256,
      height: 2048,
      scale: 2048 / 9600,
    });
    // Tall screenshot slightly over 16.7MP preserves crisp width via area scaling instead of collapsing to 4096 height.
    const tallOverBudget = resolveAnnotatorExportDimensions(1920, 9500);
    expect(tallOverBudget.width).toBeGreaterThan(1800);
    expect(tallOverBudget.height).toBeGreaterThan(9000);
  });

  it("computes balanced composer export dimensions preserving 2K/3K and tall screenshots while bounding 4K/6K pixel load", () => {
    expect(resolveComposerAnnotatorDimensions(2560, 1440)).toEqual({
      width: 2560,
      height: 1440,
      scale: 1,
    });
    expect(resolveComposerAnnotatorDimensions(1440, 4500)).toEqual({
      width: 1440,
      height: 4500,
      scale: 1,
    });
    const scaled4k = resolveComposerAnnotatorDimensions(3840, 2160);
    expect(scaled4k.width).toBeGreaterThan(3300);
    expect(scaled4k.height).toBeGreaterThan(1900);
    expect(scaled4k.width * scaled4k.height).toBeLessThanOrEqual(6_650_000);
    const scaledTall = resolveComposerAnnotatorDimensions(1200, 12000);
    expect(scaledTall.height).toBeLessThanOrEqual(8192);
    expect(scaledTall.width * scaledTall.height).toBeLessThanOrEqual(6_650_000);
  });

  it("tracks pre-optimized annotator File instances and selects fast opaque JPEG fallback only when composer PNG exceeds soft limit", async () => {
    const file = new File([new Uint8Array(16)], "annotated.png", { type: "image/png" });
    expect(isPreOptimizedImageFile(file)).toBe(false);
    expect(markPreOptimizedImageFile(file)).toBe(file);
    expect(isPreOptimizedImageFile(file)).toBe(true);

    const contextOptions: Array<unknown> = [];
    const convertCalls: Array<{ type: string; quality?: number }> = [];
    const opaquePixels = new Uint8ClampedArray(64 * 64 * 4).fill(255);
    class FakeOffscreenCanvas {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext(_kind: string, opts?: unknown) {
        contextOptions.push(opts);
        return {
          imageSmoothingEnabled: false,
          imageSmoothingQuality: "low",
          clearRect: vi.fn(),
          drawImage: vi.fn(),
          getImageData: () => ({ data: opaquePixels }),
          save: vi.fn(),
          restore: vi.fn(),
          strokeRect: vi.fn(),
        };
      }
      async convertToBlob(opts?: { type?: string; quality?: number }) {
        const type = opts?.type ?? "image/png";
        convertCalls.push({ type, quality: opts?.quality });
        if (type === "image/png") {
          return new Blob([new Uint8Array(5 * 1024 * 1024)], { type: "image/png" });
        }
        return new Blob([new Uint8Array(900 * 1024)], { type: "image/jpeg" });
      }
    }

    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
    try {
      const fakeImg = {
        naturalWidth: 2560,
        naturalHeight: 1440,
        currentSrc: "blob:test-2k",
        src: "blob:test-2k",
      } as unknown as HTMLImageElement;

      const exported = await exportCompositePng({
        img: fakeImg,
        fallbackSrc: "blob:test-2k",
        readableSource: null,
        items: [{ type: "rect", x1: 10, y1: 10, x2: 100, y2: 100, color: "#ef4444", width: 4 }],
        profile: "composer",
        pngSoftLimitBytes: 4 * 1024 * 1024,
      });

      expect(contextOptions[0]).toBeUndefined();
      expect(exported.mimeType).toBe("image/jpeg");
      expect(exported.blob.type).toBe("image/jpeg");
      expect(exported.width).toBe(2560);
      expect(exported.height).toBe(1440);
      expect(convertCalls).toEqual([
        { type: "image/png", quality: undefined },
        { type: "image/jpeg", quality: 0.94 },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("scales stroke widths with image natural dimensions and enforces a 2px floor", () => {
    expect(scaleStrokeWidth(4.0, 1000, 800)).toBe(4);
    expect(scaleStrokeWidth(4.0, 2000, 1200)).toBe(8);
    expect(scaleStrokeWidth(2.2, 200, 200)).toBe(2);
  });

  it("constrains rect/ellipse to square/circle and snaps arrows to 45° when Shift is held", () => {
    const start = { x: 100, y: 100 };
    expect(constrainDragPoint("rect", start, { x: 180, y: 130 }, false)).toEqual({
      x: 180,
      y: 130,
    });
    expect(constrainDragPoint("rect", start, { x: 180, y: 130 }, true)).toEqual({
      x: 180,
      y: 180,
    });
    expect(constrainDragPoint("ellipse", start, { x: 50, y: 120 }, true)).toEqual({
      x: 50,
      y: 150,
    });

    const arrowSnapped = constrainDragPoint("arrow", start, { x: 195, y: 112 }, true);
    expect(arrowSnapped.y).toBeCloseTo(100, 5);
    expect(arrowSnapped.x).toBeGreaterThan(190);

    const diagonal = constrainDragPoint("arrow", start, { x: 170, y: 165 }, true);
    expect(diagonal.x - start.x).toBeCloseTo(diagonal.y - start.y, 5);

    // Bounds clamping keeps Shift-constrained square and 45° arrow inside the canvas.
    const boundedSquare = constrainDragPoint("rect", { x: 100, y: 180 }, { x: 200, y: 190 }, true, {
      width: 400,
      height: 200,
    });
    expect(boundedSquare).toEqual({ x: 120, y: 200 });

    const boundedArrow = constrainDragPoint("arrow", { x: 100, y: 180 }, { x: 190, y: 250 }, true, {
      width: 400,
      height: 200,
    });
    expect(boundedArrow.y).toBeCloseTo(200, 5);
    expect(boundedArrow.x).toBeCloseTo(120, 5);

    const bottomEdgeSquare = constrainDragPoint(
      "rect",
      { x: 100, y: 200 },
      { x: 200, y: 200 },
      true,
      { width: 400, height: 200 },
    );
    expect(bottomEdgeSquare).toEqual({ x: 200, y: 100 });
  });

  it("shifts bottom-edge multi-line text upward, clamps right-edge text left, and flags text taller than the image", () => {
    const fakeCtx = {
      font: "",
      save: () => undefined,
      restore: () => undefined,
      measureText: (value: string) => ({ width: value.length * 10 }),
    } as unknown as CanvasRenderingContext2D;

    const nearBottom = layoutTextAnnotation(
      fakeCtx,
      { x: 20, y: 185, text: "Line 1\nLine 2", fontSize: 20 },
      400,
      200,
    );
    expect(nearBottom.lines).toEqual(["Line 1", "Line 2"]);
    expect(nearBottom.overflowsHeight).toBe(false);
    expect(nearBottom.startY + nearBottom.totalHeight).toBeLessThanOrEqual(200);
    expect(nearBottom.startY).toBeLessThan(185);
    expect(nearBottom.startX).toBe(20);

    const nearRight = layoutTextAnnotation(
      fakeCtx,
      { x: 399, y: 20, text: "注", fontSize: 20 },
      400,
      200,
    );
    expect(nearRight.startX).toBeLessThan(399);
    expect(nearRight.startX).toBeLessThanOrEqual(352);

    const tooTall = layoutTextAnnotation(
      fakeCtx,
      { x: 20, y: 10, text: "1\n2\n3\n4\n5\n6", fontSize: 40 },
      400,
      200,
    );
    expect(tooTall.overflowsHeight).toBe(true);
    expect(tooTall.startY).toBe(0);
  });

  it("computes the next sequential number badge index", () => {
    expect(nextAnnotationNumber([])).toBe(1);
    expect(
      nextAnnotationNumber([
        { type: "rect", x1: 0, y1: 0, x2: 10, y2: 10, color: "#ef4444", width: 4 },
        { type: "number", x: 50, y: 50, num: 2, color: "#ef4444", radius: 16 },
        { type: "number", x: 80, y: 80, num: 5, color: "#ef4444", radius: 16 },
      ]),
    ).toBe(6);
  });

  it("builds sanitized PNG filenames with deterministic timestamps", () => {
    const fixed = new Date("2026-04-12T08:09:10.000Z");
    expect(buildAnnotatedFilename("bug report: modal/v2.webp", fixed)).toBe(
      "bug-report-modal-v2-20260412080910.png",
    );
    expect(buildAnnotatedFilename("", fixed)).toBe("annotated-20260412080910.png");
    expect(buildAnnotatedFilename("   ", fixed)).toBe("annotated-20260412080910.png");
  });

  it("merges partial annotator labels onto English defaults", () => {
    const resolved = resolveImageAnnotatorLabels({ insert: "插入输入框", replace: "替换原图" });
    expect(resolved.insert).toBe("插入输入框");
    expect(resolved.replace).toBe("替换原图");
    expect(resolved.rect).toBe(DEFAULT_IMAGE_ANNOTATOR_LABELS.rect);
  });

  it("densifies mosaic stroke segments without leaving unpixelated gaps and keeps single-click stamps", () => {
    expect(interpolateMosaicPoints([{ x: 20, y: 30 }], 20)).toEqual([{ x: 20, y: 30 }]);
    const dense = interpolateMosaicPoints(
      [
        { x: 0, y: 0 },
        { x: 80, y: 0 },
      ],
      20,
    );
    expect(dense.length).toBeGreaterThanOrEqual(10);
    for (let i = 1; i < dense.length; i += 1) {
      expect(
        Math.hypot(dense[i]!.x - dense[i - 1]!.x, dense[i]!.y - dense[i - 1]!.y),
      ).toBeLessThanOrEqual(10);
    }
  });

  it("proportionally scales annotations when a preview thumbnail upgrades to full resolution", () => {
    const rect = scaleAnnotationItem(
      { type: "rect", x1: 100, y1: 80, x2: 250, y2: 200, color: "#ef4444", width: 4 },
      4,
      4,
    );
    expect(rect).toEqual({
      type: "rect",
      x1: 400,
      y1: 320,
      x2: 1000,
      y2: 800,
      color: "#ef4444",
      width: 16,
    });
    const text = scaleAnnotationItem(
      { type: "text", x: 50, y: 60, text: "Check", color: "#ef4444", fontSize: 24 },
      2,
      2,
    );
    expect(text).toEqual({
      type: "text",
      x: 100,
      y: 120,
      text: "Check",
      color: "#ef4444",
      fontSize: 48,
    });
  });
});

describe("ImageLightbox inline annotation integration", () => {
  let host: HTMLDivElement;
  let root: Root;
  const originalResizeObserver = globalThis.ResizeObserver;

  beforeEach(() => {
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    globalThis.ResizeObserver = originalResizeObserver;
    vi.restoreAllMocks();
  });

  it("keeps plain ImageLightbox free of annotator UI when annotate prop is omitted", async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        createElement(ImageLightbox, {
          src: "data:image/png;base64,iVBORw0KGgo=",
          alt: "sample.png",
          labels: { dialog: "Image preview", close: "Close preview" },
          onClose,
        }),
      );
      await Promise.resolve();
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.hasAttribute("data-image-annotator-native")).toBe(false);
    expect(document.querySelector('[role="toolbar"]')).toBeNull();
  });

  it("supports controlled open exit retention, gallery navigation, and explicit returnFocusTarget", async () => {
    vi.useFakeTimers();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      media: "",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as typeof window.matchMedia;

    const opener = document.createElement("button");
    opener.textContent = "Opener";
    document.body.appendChild(opener);

    try {
      const onClose = vi.fn();
      const onPrevious = vi.fn();
      const onNext = vi.fn();

      await act(async () => {
        root.render(
          createElement(ImageLightbox, {
            open: true,
            src: "data:image/png;base64,iVBORw0KGgo=",
            alt: "slide-1.png",
            labels: { dialog: "Gallery", close: "Close" },
            navigation: {
              previousLabel: "Previous",
              nextLabel: "Next",
              counter: "1 / 3",
              onPrevious,
              onNext,
            },
            returnFocusTarget: opener,
            onClose,
          }),
        );
      });

      const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.getAttribute("data-leaving")).toBeNull();
      expect(dialog?.textContent).toContain("1 / 3");

      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      });
      expect(onNext).toHaveBeenCalledTimes(1);
      expect(onPrevious).toHaveBeenCalledTimes(1);

      // Closing keeps the cached last frame mounted with data-leaving="true" for 160ms
      // and restores focus to returnFocusTarget immediately.
      await act(async () => {
        root.render(
          createElement(ImageLightbox, {
            open: false,
            src: "",
            alt: "",
            labels: { dialog: "Gallery", close: "Close" },
            returnFocusTarget: opener,
            onClose,
          }),
        );
      });

      const leavingDialog = document.querySelector<HTMLElement>('[role="dialog"]');
      expect(leavingDialog).not.toBeNull();
      expect(leavingDialog?.getAttribute("data-leaving")).toBe("true");
      expect(leavingDialog?.querySelector("img")?.getAttribute("src")).toBe(
        "data:image/png;base64,iVBORw0KGgo=",
      );
      expect(document.activeElement).toBe(opener);

      await act(async () => {
        vi.advanceTimersByTime(170);
      });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      opener.remove();
      window.matchMedia = originalMatchMedia;
      vi.useRealTimers();
    }
  });

  it("mounts the lazy annotator dock, handles tool shortcuts, and scopes Escape to popovers first", async () => {
    const onClose = vi.fn();
    const onInsert = vi.fn(() => true);
    const onReplace = vi.fn(() => true);

    await import("../src/ImageAnnotator.tsx");
    await act(async () => {
      root.render(
        createElement(ImageLightbox, {
          src: "data:image/png;base64,iVBORw0KGgo=",
          alt: "ui-shot.png",
          labels: { dialog: "Image preview", close: "Close preview" },
          onClose,
          annotate: {
            fileName: "ui-shot.png",
            onInsert,
            onReplace,
          },
        }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
    expect(dialog?.hasAttribute("data-image-annotator-native")).toBe(false);
    expect(document.querySelector('[role="toolbar"]')).toBeNull();

    // Clicking the Annotate trigger activates and mounts the lazy annotator dock on demand.
    const triggerBtn = document.querySelector<HTMLButtonElement>("[data-image-annotator-trigger]");
    expect(triggerBtn).not.toBeNull();
    await act(async () => {
      triggerBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dialog?.hasAttribute("data-image-annotator-native")).toBe(true);
    expect(document.querySelector("[data-image-annotator-trigger]")).toBeNull();

    const toolbar = document.querySelector<HTMLElement>('[role="toolbar"]');
    expect(toolbar).not.toBeNull();

    // Default tool is view (Pan & Read); pressing "a" switches to arrow via shortcut.
    const viewBtn = document.querySelector<HTMLButtonElement>('[data-tool-btn="view"]');
    const arrowBtn = document.querySelector<HTMLButtonElement>('[data-tool-btn="arrow"]');
    expect(viewBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(arrowBtn?.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }),
      );
    });
    expect(arrowBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(viewBtn?.getAttribute("aria-pressed")).toBe("false");

    // Opening the style popover and pressing Escape closes the popover without closing the lightbox.
    const styleTrigger = document.querySelector<HTMLButtonElement>("[data-style-trigger]");
    expect(styleTrigger?.getAttribute("aria-expanded")).toBe("false");
    await act(async () => {
      styleTrigger?.click();
    });
    expect(styleTrigger?.getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(styleTrigger?.getAttribute("aria-expanded")).toBe("false");
    expect(onClose).not.toHaveBeenCalled();

    // A second Escape closes the lightbox cleanly.
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("routes annotated files to the owning conversation composer while temporarily marking the lightbox inert and respects composer rejection", async () => {
    const content = document.createElement("div");
    content.setAttribute("data-conversation-content", "");
    const origin = document.createElement("button");
    const seat = document.createElement("div");
    seat.setAttribute("data-composer-seat", "");
    content.append(origin, seat);

    const fakeDialog = document.createElement("div");
    fakeDialog.setAttribute("role", "dialog");
    fakeDialog.setAttribute("aria-modal", "true");
    fakeDialog.setAttribute("data-image-annotator-native", "");
    document.body.append(content, fakeDialog);

    let sawInertDuringDispatch = false;
    let receivedName = "";
    let allowInsert = true;
    seat.addEventListener(ANNOTATED_IMAGE_INSERT_EVENT, (event) => {
      sawInertDuringDispatch = fakeDialog.hasAttribute("inert");
      const detail = (event as CustomEvent<AnnotatedImageInsertDetail>).detail;
      receivedName = detail.file.name;
      detail.accepted = allowInsert;
      event.preventDefault();
    });

    try {
      const file = new File([new Uint8Array([1, 2, 3])], "annotated.png", { type: "image/png" });
      const accepted = await routeAnnotatedFileToComposer(file, origin, document);
      expect(accepted).toBe(true);
      expect(sawInertDuringDispatch).toBe(true);
      expect(receivedName).toBe("annotated.png");
      expect(fakeDialog.hasAttribute("inert")).toBe(false);

      // When the owning composer rejects the file (e.g. quota exceeded), routeAnnotatedFileToComposer returns false.
      allowInsert = false;
      const rejected = await routeAnnotatedFileToComposer(file, origin, document);
      expect(rejected).toBe(false);
      expect(fakeDialog.hasAttribute("inert")).toBe(false);

      // Split-pane isolation: an image inside pane A whose composer rejects/is absent must NEVER
      // spill into a writable pane B composer.
      const paneB = document.createElement("div");
      paneB.setAttribute("data-conversation-content", "");
      const seatB = document.createElement("div");
      seatB.setAttribute("data-composer-seat", "");
      seatB.getBoundingClientRect = () =>
        ({
          width: 400,
          height: 60,
          top: 0,
          left: 0,
          right: 400,
          bottom: 60,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      paneB.append(seatB);
      document.body.append(paneB);
      let paneBReceived = false;
      seatB.addEventListener(ANNOTATED_IMAGE_INSERT_EVENT, (event) => {
        paneBReceived = true;
        const detail = (event as CustomEvent<AnnotatedImageInsertDetail>).detail;
        detail.accepted = true;
        event.preventDefault();
      });
      try {
        const spilled = await routeAnnotatedFileToComposer(file, origin, document);
        expect(spilled).toBe(false);
        expect(paneBReceived).toBe(false);
      } finally {
        paneB.remove();
      }
    } finally {
      content.remove();
      fakeDialog.remove();
    }
  });

  it("handles Shadow DOM Tab trapping, blurs active text editor on mask mousedown without closing, and wraps fallback above mask", async () => {
    const shadowHost = document.createElement("div");
    const shadowRoot = shadowHost.attachShadow({ mode: "open" });
    const portalTarget = document.createElement("div");
    shadowRoot.appendChild(portalTarget);
    document.body.appendChild(shadowHost);

    try {
      const onClose = vi.fn();
      const onPrev = vi.fn();
      const onNext = vi.fn();

      await act(async () => {
        root.render(
          createElement(
            PortalContainerProvider,
            { container: portalTarget },
            createElement(ImageLightbox, {
              open: true,
              src: "data:image/png;base64,iVBORw0KGgo=",
              alt: "shadow.png",
              labels: { dialog: "Shadow preview", close: "Close" },
              navigation: {
                previousLabel: "Previous",
                nextLabel: "Next",
                onPrevious: onPrev,
                onNext,
              },
              onClose,
            }),
          ),
        );
      });

      const dialog = shadowRoot.querySelector<HTMLElement>('[role="dialog"]');
      expect(dialog).not.toBeNull();
      const buttons = Array.from(dialog!.querySelectorAll<HTMLButtonElement>("button"));
      expect(buttons.length).toBe(3);
      // Focus the middle button inside Shadow DOM: Tab must NOT wrap back to first button.
      buttons[1]!.focus();
      expect(shadowRoot.activeElement).toBe(buttons[1]);
      const tabEvent = new KeyboardEvent("keydown", {
        key: "Tab",
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        document.dispatchEvent(tabEvent);
      });
      expect(tabEvent.defaultPrevented).toBe(false);
      // Shift+Tab from first button wraps to last button inside Shadow DOM.
      buttons[0]!.focus();
      const shiftTabEvent = new KeyboardEvent("keydown", {
        key: "Tab",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => {
        document.dispatchEvent(shiftTabEvent);
      });
      expect(shiftTabEvent.defaultPrevented).toBe(true);
      expect(shadowRoot.activeElement).toBe(buttons[2]);

      // Focusing a text annotator editor inside Shadow DOM prevents mask mousedown from closing.
      const editor = document.createElement("textarea");
      editor.setAttribute("data-image-annotator-text-editor", "");
      dialog!.appendChild(editor);
      editor.focus();
      expect(shadowRoot.activeElement).toBe(editor);
      const mask = dialog!.querySelector<HTMLElement>('[aria-hidden="true"]');
      expect(mask).not.toBeNull();
      await act(async () => {
        mask!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      });
      expect(onClose).not.toHaveBeenCalled();
      expect(shadowRoot.activeElement).not.toBe(editor);

      // Arrow keys while editing text inside Shadow DOM must not trigger navigation.
      editor.focus();
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      });
      expect(onNext).not.toHaveBeenCalled();

      // Fallback card is wrapped inside its own container element above the mask.
      await act(async () => {
        root.render(
          createElement(
            PortalContainerProvider,
            { container: portalTarget },
            createElement(ImageLightbox, {
              open: true,
              src: "",
              alt: "pending.png",
              labels: { dialog: "Pending preview", close: "Close" },
              fallback: createElement("div", { role: "status" }, "Loading..."),
              onClose,
            }),
          ),
        );
      });
      const fallbackStatus = shadowRoot.querySelector<HTMLElement>('[role="status"]');
      expect(fallbackStatus).not.toBeNull();
      expect(fallbackStatus!.parentElement).not.toBe(dialog);
      expect(fallbackStatus!.parentElement?.className).toContain("fallback");
    } finally {
      shadowHost.remove();
    }
  });

  it("does not steal focus on close when another control already claimed focus", async () => {
    const opener = document.createElement("button");
    const other = document.createElement("button");
    document.body.append(opener, other);

    try {
      await act(async () => {
        root.render(
          createElement(ImageLightbox, {
            open: true,
            src: "data:image/png;base64,iVBORw0KGgo=",
            alt: "sample.png",
            labels: { dialog: "Preview", close: "Close" },
            returnFocusTarget: opener,
            onClose: vi.fn(),
          }),
        );
      });

      other.focus();
      expect(document.activeElement).toBe(other);

      await act(async () => {
        root.render(
          createElement(ImageLightbox, {
            open: false,
            src: "",
            alt: "",
            labels: { dialog: "Preview", close: "Close" },
            returnFocusTarget: opener,
            onClose: vi.fn(),
          }),
        );
      });

      expect(document.activeElement).toBe(other);
    } finally {
      opener.remove();
      other.remove();
    }
  });

  it("isolates annotator sessions when closed and reopened within the exit window", async () => {
    vi.useFakeTimers();
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      media: "",
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }) as unknown as typeof window.matchMedia;

    try {
      const onClose = vi.fn();
      await import("../src/ImageAnnotator.tsx");
      const renderLightbox = (open: boolean) =>
        createElement(ImageLightbox, {
          open,
          src: open ? "data:image/png;base64,iVBORw0KGgo=" : "",
          alt: "ui-shot.png",
          labels: { dialog: "Image preview", close: "Close preview" },
          onClose,
          annotate: {
            fileName: "ui-shot.png",
            onInsert: () => true,
          },
        });

      await act(async () => {
        root.render(renderLightbox(true));
        await Promise.resolve();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>("[data-image-annotator-trigger]")?.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      // Switch tool to arrow in session 1.
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }),
        );
      });
      expect(document.querySelector('[data-tool-btn="arrow"]')?.getAttribute("aria-pressed")).toBe(
        "true",
      );

      // Close and reopen before the 160ms exit timer expires: lightbox returns to plain preview,
      // and clicking Annotate again mounts a fresh annotator session cleanly.
      await act(async () => {
        root.render(renderLightbox(false));
      });
      await act(async () => {
        vi.advanceTimersByTime(50);
        root.render(renderLightbox(true));
        await Promise.resolve();
      });
      expect(document.querySelector('[role="toolbar"]')).toBeNull();
      const reopenedTrigger = document.querySelector<HTMLButtonElement>(
        "[data-image-annotator-trigger]",
      );
      expect(reopenedTrigger).not.toBeNull();
      await act(async () => {
        reopenedTrigger!.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(document.querySelector('[data-tool-btn="view"]')?.getAttribute("aria-pressed")).toBe(
        "true",
      );
      expect(document.querySelector('[data-tool-btn="arrow"]')?.getAttribute("aria-pressed")).toBe(
        "false",
      );
    } finally {
      window.matchMedia = originalMatchMedia;
      vi.useRealTimers();
    }
  });

  it("mounts the reader Zoom HUD, stretches small images, handles hotkeys/wheel/Space-pan, and cleans up multi-touch pinch safely", async () => {
    const onClose = vi.fn();
    await import("../src/ImageAnnotator.tsx");
    const originalInnerWidth = window.innerWidth;
    const originalInnerHeight = window.innerHeight;
    const originalMatchMedia = window.matchMedia;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1440 });
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 900 });
    window.matchMedia = vi.fn((query: string) => ({
      matches: query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })) as unknown as typeof window.matchMedia;

    try {
      await act(async () => {
        root.render(
          createElement(ImageLightbox, {
            src: "data:image/png;base64,iVBORw0KGgo=",
            alt: "small-shot.png",
            labels: { dialog: "Image preview", close: "Close preview" },
            onClose,
            annotate: {
              fileName: "small-shot.png",
              onInsert: () => true,
            },
          }),
        );
        await Promise.resolve();
      });
      await act(async () => {
        document.querySelector<HTMLButtonElement>("[data-image-annotator-trigger]")?.click();
        await Promise.resolve();
        await Promise.resolve();
      });

      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      const img = dialog.querySelector<HTMLImageElement>("img")!;
      const canvas = dialog.querySelector<HTMLCanvasElement>("[data-image-annotator-canvas]")!;
      const zoomHud = dialog.querySelector<HTMLElement>("[data-image-reader-zoom-hud]");
      expect(zoomHud).not.toBeNull();

      // Simulate a loaded small 300x180 screenshot: auto-stretches to 300% and marks data-reader-stage.
      Object.defineProperty(img, "naturalWidth", { configurable: true, value: 300 });
      Object.defineProperty(img, "naturalHeight", { configurable: true, value: 180 });
      Object.defineProperty(img, "complete", { configurable: true, value: true });
      await act(async () => {
        img.dispatchEvent(new Event("load"));
      });

      expect(img.dataset.readerStage).toBe("true");
      expect(zoomHud?.querySelector("[data-zoom-action='readout']")?.textContent).toBe("300%");
      expect(zoomHud?.querySelector("[data-zoom-dimensions]")?.textContent).toBe("300×180");

      // Pressing "1" snaps to 1:1 (100%); pressing "f" fits stage (>300%).
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
      });
      expect(zoomHud?.querySelector("[data-zoom-action='readout']")?.textContent).toBe("100%");
      expect(
        zoomHud?.querySelector("[data-zoom-preset='actual']")?.getAttribute("aria-pressed"),
      ).toBe("true");

      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", bubbles: true }));
      });
      expect(zoomHud?.querySelector("[data-zoom-preset='fit']")?.getAttribute("aria-pressed")).toBe(
        "true",
      );

      // Wheel zoom changes zoom cleanly without closing the dialog.
      const beforeWheel = zoomHud?.querySelector("[data-zoom-action='readout']")?.textContent;
      await act(async () => {
        dialog.dispatchEvent(
          new WheelEvent("wheel", {
            deltaY: -120,
            clientX: 720,
            clientY: 450,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(zoomHud?.querySelector("[data-zoom-action='readout']")?.textContent).not.toBe(
        beforeWheel,
      );

      // Switching to rect tool and holding Space toggles grab cursor; blur clears it.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
      });
      await act(async () => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", { key: " ", code: "Space", bubbles: true }),
        );
      });
      expect(canvas.dataset.cursor).toBe("grab");
      await act(async () => {
        window.dispatchEvent(new Event("blur"));
      });
      expect(canvas.dataset.cursor).not.toBe("grab");

      // Multi-touch pinch captures every touch pointer (including 2nd finger) and recovers when
      // a finger lifts on window instead of the canvas.
      const capturedIds: number[] = [];
      canvas.setPointerCapture = vi.fn((id: number) => {
        capturedIds.push(id);
      });
      canvas.hasPointerCapture = vi.fn(() => false);
      canvas.releasePointerCapture = vi.fn();

      const PointerEventCtor = window.PointerEvent ?? MouseEvent;
      await act(async () => {
        canvas.dispatchEvent(
          new PointerEventCtor("pointerdown", {
            pointerId: 11,
            pointerType: "touch",
            button: 0,
            clientX: 680,
            clientY: 450,
            bubbles: true,
          } as PointerEventInit),
        );
        canvas.dispatchEvent(
          new PointerEventCtor("pointerdown", {
            pointerId: 12,
            pointerType: "touch",
            button: 0,
            clientX: 760,
            clientY: 450,
            bubbles: true,
          } as PointerEventInit),
        );
      });
      expect(Array.from(new Set(capturedIds))).toEqual([11, 12]);

      // Lift 2nd finger on window (simulating release over toolbar/outside canvas).
      await act(async () => {
        window.dispatchEvent(
          new PointerEventCtor("pointerup", {
            pointerId: 12,
            pointerType: "touch",
            bubbles: true,
          } as PointerEventInit),
        );
        window.dispatchEvent(
          new PointerEventCtor("pointerup", {
            pointerId: 11,
            pointerType: "touch",
            bubbles: true,
          } as PointerEventInit),
        );
      });
      expect(onClose).not.toHaveBeenCalled();

      // Reset to 1:1 (300x180 centered in 1440x900) so (5, 5) is clearly on the dimmed backdrop.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "1", bubbles: true }));
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "v", bubbles: true }));
      });
      await act(async () => {
        canvas.dispatchEvent(
          new PointerEventCtor("pointerdown", {
            pointerId: 21,
            pointerType: "mouse",
            button: 0,
            clientX: 5,
            clientY: 5,
            bubbles: true,
          } as PointerEventInit),
        );
        canvas.dispatchEvent(
          new PointerEventCtor("pointerup", {
            pointerId: 21,
            pointerType: "mouse",
            button: 0,
            clientX: 5,
            clientY: 5,
            bubbles: true,
          } as PointerEventInit),
        );
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      window.matchMedia = originalMatchMedia;
      Object.defineProperty(window, "innerWidth", {
        configurable: true,
        value: originalInnerWidth,
      });
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value: originalInnerHeight,
      });
    }
  });

  it("waits for ensureOriginalReady before exporting and marks inserted File as pre-optimized", async () => {
    const onClose = vi.fn();
    const insertedFiles: File[] = [];
    let resolveOriginal!: (url: string | null) => void;
    const originalPromise = new Promise<string | null>((resolve) => {
      resolveOriginal = resolve;
    });
    const drawnSizes: Array<{ w: number; h: number }> = [];

    class FakeOffscreenCanvas {
      constructor(
        public width: number,
        public height: number,
      ) {}
      getContext() {
        return {
          imageSmoothingEnabled: false,
          imageSmoothingQuality: "low",
          drawImage: (_img: unknown, _x: number, _y: number, w: number, h: number) => {
            drawnSizes.push({ w, h });
          },
          save: vi.fn(),
          restore: vi.fn(),
        };
      }
      async convertToBlob() {
        return new Blob([new Uint8Array(64)], { type: "image/png" });
      }
    }

    const OriginalImage = globalThis.Image;
    class FakeImage {
      naturalWidth = 2560;
      naturalHeight = 1440;
      complete = true;
      currentSrc = "";
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private _src = "";
      get src(): string {
        return this._src;
      }
      set src(value: string) {
        this._src = value;
        this.currentSrc = value;
        queueMicrotask(() => {
          this.onload?.();
        });
      }
    }

    vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
    vi.stubGlobal("Image", FakeImage);
    try {
      await import("../src/ImageAnnotator.tsx");
      await act(async () => {
        root.render(
          createElement(ImageLightbox, {
            src: "blob:thumb-480",
            alt: "hd-shot.png",
            labels: { dialog: "Image preview", close: "Close preview" },
            onClose,
            annotate: {
              fileName: "hd-shot.png",
              ensureOriginalReady: () => originalPromise,
              onInsert: (file) => {
                insertedFiles.push(file);
                return true;
              },
            },
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });

      const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
      const trigger = dialog.querySelector<HTMLButtonElement>("[data-image-annotator-trigger]");
      if (trigger !== null) {
        await act(async () => {
          trigger.click();
          await Promise.resolve();
          await Promise.resolve();
        });
      }

      const img = dialog.querySelector<HTMLImageElement>("img")!;
      Object.defineProperty(img, "naturalWidth", { configurable: true, value: 480 });
      Object.defineProperty(img, "naturalHeight", { configurable: true, value: 270 });
      Object.defineProperty(img, "complete", { configurable: true, value: true });
      await act(async () => {
        img.dispatchEvent(new Event("load"));
      });

      const insertBtn = dialog.querySelector<HTMLButtonElement>('[data-tip*="Insert"]')!;
      expect(insertBtn).not.toBeNull();
      await act(async () => {
        insertBtn.click();
        await Promise.resolve();
      });
      expect(insertedFiles).toHaveLength(0);
      expect(insertBtn.getAttribute("aria-busy")).toBe("true");

      await act(async () => {
        resolveOriginal("blob:original-2560");
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(drawnSizes).toEqual([{ w: 2560, h: 1440 }]);
      expect(insertedFiles).toHaveLength(1);
      expect(isPreOptimizedImageFile(insertedFiles[0]!)).toBe(true);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal("Image", OriginalImage);
      vi.unstubAllGlobals();
    }
  });
});
