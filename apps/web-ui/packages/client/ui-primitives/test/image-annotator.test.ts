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

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MockResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

describe("image-annotator core helpers", () => {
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
    expect(dialog?.hasAttribute("data-image-annotator-native")).toBe(true);

    const toolbar = document.querySelector<HTMLElement>('[role="toolbar"]');
    expect(toolbar).not.toBeNull();

    // Default tool is rect; pressing "a" switches to arrow via shortcut.
    const rectBtn = document.querySelector<HTMLButtonElement>('[data-tool-btn="rect"]');
    const arrowBtn = document.querySelector<HTMLButtonElement>('[data-tool-btn="arrow"]');
    expect(rectBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(arrowBtn?.getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "a", bubbles: true, cancelable: true }),
      );
    });
    expect(arrowBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(rectBtn?.getAttribute("aria-pressed")).toBe("false");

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

      // Close and reopen before the 160ms exit timer expires: annotator must remount cleanly.
      await act(async () => {
        root.render(renderLightbox(false));
      });
      await act(async () => {
        vi.advanceTimersByTime(50);
        root.render(renderLightbox(true));
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(document.querySelector('[data-tool-btn="rect"]')?.getAttribute("aria-pressed")).toBe(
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
});
