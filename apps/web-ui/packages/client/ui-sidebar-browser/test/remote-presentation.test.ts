// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SIDEBAR_BROWSER_FRAME_HEADER_BYTES } from "@codexhost/shared-contracts/sidebar-browser";
import type { BrowserStreamMetrics } from "../src/client/browser/BrowserFrame.ts";
import {
  computeStreamCanvasLayout,
  RemotePresentation,
} from "../src/client/remote/RemotePresentation.ts";

describe("computeStreamCanvasLayout", () => {
  it("stays flush at (0, 0) without a device frame when the remote frame fills the container", () => {
    expect(computeStreamCanvasLayout(600, 800, 600, 800)).toEqual({
      scale: 1,
      displayWidth: 600,
      displayHeight: 800,
      sourceWidth: 600,
      sourceHeight: 800,
      offsetX: 0,
      offsetY: 0,
      framed: false,
    });

    // Sub-threshold 1-2px rounding differences stay flush rather than flickering a frame.
    expect(computeStreamCanvasLayout(599, 798, 600, 800).framed).toBe(false);
  });

  it("frames a fixed-aspect landscape viewport with symmetric side padding and optical HUD clearance", () => {
    const layout = computeStreamCanvasLayout(1280, 800, 640, 860);
    expect(layout).toEqual({
      scale: 600 / 1280,
      displayWidth: 600,
      displayHeight: 375,
      sourceWidth: 1280,
      sourceHeight: 800,
      offsetX: 20,
      offsetY: 219,
      framed: true,
    });
    // Optical vertical center sits slightly above geometric midpoint to leave breathing room for the bottom HUD.
    const bottomSpace = 860 - layout.offsetY - layout.displayHeight;
    expect(layout.offsetX).toBeGreaterThan(0);
    expect(bottomSpace).toBeGreaterThan(layout.offsetY);
  });

  it("keeps breathing insets around a landscape frame on 390px mobile widths", () => {
    const layout = computeStreamCanvasLayout(1280, 800, 390, 768);
    expect(layout).toEqual({
      scale: 366 / 1280,
      displayWidth: 366,
      displayHeight: 229,
      sourceWidth: 1280,
      sourceHeight: 800,
      offsetX: 12,
      offsetY: 246,
      framed: true,
    });
  });

  it("centers a portrait mobile preset inside a desktop sidebar while preserving stage padding", () => {
    const layout = computeStreamCanvasLayout(390, 844, 640, 900);
    expect(layout.scale).toBeCloseTo(812 / 844, 6);
    expect(layout.displayWidth).toBe(375);
    expect(layout.displayHeight).toBe(812);
    expect(layout.offsetX).toBe(133);
    expect(layout.offsetY).toBe(20);
    expect(layout.framed).toBe(true);
  });

  it("scales and centers a portrait preset horizontally when constrained by container height", () => {
    const layout = computeStreamCanvasLayout(390, 844, 640, 700);
    expect(layout.scale).toBeCloseTo(612 / 844, 6);
    expect(layout.displayHeight).toBe(612);
    expect(layout.displayWidth).toBe(283);
    expect(layout.offsetX).toBe(179);
    expect(layout.offsetY).toBe(20);
    expect(layout.framed).toBe(true);
  });

  it("stays bounded with positive integer geometry in tiny containers", () => {
    const layout = computeStreamCanvasLayout(1280, 800, 80, 60);
    expect(layout.framed).toBe(true);
    expect(layout.displayWidth).toBeGreaterThanOrEqual(1);
    expect(layout.displayHeight).toBeGreaterThanOrEqual(1);
    expect(layout.offsetX).toBeGreaterThanOrEqual(0);
    expect(layout.offsetY).toBeGreaterThanOrEqual(0);
    expect(layout.offsetX + layout.displayWidth).toBeLessThanOrEqual(80);
    expect(layout.offsetY + layout.displayHeight).toBeLessThanOrEqual(60);
  });

  it("falls back cleanly before container measurement", () => {
    expect(computeStreamCanvasLayout(1280, 800, 0, 0)).toEqual({
      scale: 1,
      displayWidth: 1280,
      displayHeight: 800,
      sourceWidth: 1280,
      sourceHeight: 800,
      offsetX: 0,
      offsetY: 0,
      framed: false,
    });
  });
});

describe("RemotePresentation centered frame metrics and pointer coordinate alignment", () => {
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const originalResizeObserver = globalThis.ResizeObserver;

  afterEach(() => {
    document.body.innerHTML = "";
    Object.defineProperty(globalThis, "createImageBitmap", {
      value: originalCreateImageBitmap,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "ResizeObserver", {
      value: originalResizeObserver,
      configurable: true,
      writable: true,
    });
    vi.restoreAllMocks();
  });

  it("aligns DOM canvas geometry, streamMetrics, mouse coordinates, and editable focus in framed mode", async () => {
    class FakeResizeObserver {
      observe(): void {}
      disconnect(): void {}
    }
    Object.defineProperty(globalThis, "ResizeObserver", {
      value: FakeResizeObserver,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "createImageBitmap", {
      value: vi.fn(async () => ({
        width: 1280,
        height: 800,
        close: vi.fn(),
      })),
      configurable: true,
      writable: true,
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);

    const host = document.createElement("div");
    host.id = "remote-viewport-test";
    document.body.appendChild(host);

    const sent: unknown[] = [];
    const metricsHistory: Array<BrowserStreamMetrics | undefined> = [];
    const presentation = new RemotePresentation((message) => sent.push(message), "Remote page", {
      onStreamMetrics: (metrics) => {
        metricsHistory.push(metrics);
      },
    });
    const unmount = presentation.mount(host.id);

    const root = host.firstElementChild as HTMLDivElement;
    const canvas = root.querySelector("canvas") as HTMLCanvasElement;
    const textarea = root.querySelector("textarea") as HTMLTextAreaElement;
    vi.spyOn(root, "getBoundingClientRect").mockReturnValue({
      x: 100,
      y: 50,
      left: 100,
      top: 50,
      right: 740,
      bottom: 910,
      width: 640,
      height: 860,
      toJSON: () => ({}),
    } as DOMRect);

    const frameBuffer = new ArrayBuffer(SIDEBAR_BROWSER_FRAME_HEADER_BYTES + 8);
    await presentation.draw(
      frameBuffer,
      {
        sequence: 1,
        generation: 1,
        width: 1280,
        height: 800,
        format: "jpeg",
      },
      () => true,
    );

    // Canvas CSS placement, stage framed flag, and streamMetrics match to the exact integer pixel.
    expect(root.dataset.framed).toBe("true");
    expect(canvas.dataset.framed).toBe("true");
    expect(canvas.style.width).toBe("600px");
    expect(canvas.style.height).toBe("375px");
    expect(canvas.style.left).toBe("20px");
    expect(canvas.style.top).toBe("219px");
    const latestMetrics = metricsHistory.at(-1);
    expect(latestMetrics).toEqual({
      scale: 600 / 1280,
      displayWidth: 600,
      displayHeight: 375,
      sourceWidth: 1280,
      sourceHeight: 800,
      offsetX: 20,
      offsetY: 219,
    });

    // Mock the framed canvas bounding rect (root left=100 + offsetX=20 => 120, top=50 + offsetY=219 => 269).
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      x: 120,
      y: 269,
      left: 120,
      top: 269,
      right: 720,
      bottom: 644,
      width: 600,
      height: 375,
      toJSON: () => ({}),
    } as DOMRect);

    presentation.setEditables({
      type: "editable",
      generation: 1,
      regions: [{ x: 600, y: 380, width: 80, height: 40 }],
    });

    const focusSpy = vi.spyOn(textarea, "focus");
    canvas.dispatchEvent(
      new MouseEvent("mousedown", {
        bubbles: true,
        cancelable: true,
        clientX: 420, // 120 + 300 => 300 / 600 * 1280 = 640
        clientY: 456.5, // 269 + 187.5 => 187.5 / 375 * 800 = 400
        button: 0,
        detail: 1,
      }),
    );

    const mouseEvent = sent.find(
      (msg): msg is { type: "mouse"; action: string; x: number; y: number } =>
        typeof msg === "object" && msg !== null && (msg as { type?: string }).type === "mouse",
    );
    expect(mouseEvent).toMatchObject({ type: "mouse", action: "down", x: 640, y: 400 });
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // Desktop visible reports touch: false so the server skips touch-only editable DOM scans.
    expect(presentation.current).toContainEqual({
      type: "visible",
      visible: false,
      touch: false,
    });

    // Wheel delta is compensated by 1/scale (1280/600) for 1:1 scroll feel in scaled sidebars.
    canvas.dispatchEvent(
      new WheelEvent("wheel", {
        bubbles: true,
        cancelable: true,
        clientX: 420,
        clientY: 456.5,
        deltaX: 10,
        deltaY: 50,
        deltaMode: WheelEvent.DOM_DELTA_PIXEL,
      }),
    );
    const wheelEvent = sent.find(
      (msg): msg is { type: "wheel"; deltaX: number; deltaY: number } =>
        typeof msg === "object" && msg !== null && (msg as { type?: string }).type === "wheel",
    );
    expect(wheelEvent?.deltaX).toBeCloseTo(10 * (1280 / 600), 6);
    expect(wheelEvent?.deltaY).toBeCloseTo(50 * (1280 / 600), 6);

    // Repeating the same frame dimensions does not re-read root getBoundingClientRect().
    const rootRectSpy = vi.spyOn(root, "getBoundingClientRect");
    rootRectSpy.mockClear();
    await presentation.draw(
      frameBuffer,
      {
        sequence: 2,
        generation: 1,
        width: 1280,
        height: 800,
        format: "jpeg",
      },
      () => true,
    );
    expect(rootRectSpy).not.toHaveBeenCalled();

    // Switching to a full-fill frame removes the device frame and resets offsets to (0, 0).
    await presentation.draw(
      frameBuffer,
      {
        sequence: 3,
        generation: 2,
        width: 640,
        height: 860,
        format: "jpeg",
      },
      () => true,
    );
    expect(root.dataset.framed).toBeUndefined();
    expect(canvas.dataset.framed).toBeUndefined();
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("0px");
    expect(metricsHistory.at(-1)).toEqual({
      scale: 1,
      displayWidth: 640,
      displayHeight: 860,
      sourceWidth: 640,
      sourceHeight: 860,
      offsetX: 0,
      offsetY: 0,
    });

    // Sustained hidden while not visible releases the canvas backing store and drops late decoded frames.
    const lateBitmapClose = vi.fn();
    const lateGate = Promise.withResolvers<void>();
    (globalThis.createImageBitmap as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => {
      await lateGate.promise;
      return {
        width: 640,
        height: 860,
        close: lateBitmapClose,
      };
    });
    const lateDraw = presentation.draw(
      frameBuffer,
      {
        sequence: 3,
        generation: 2,
        width: 640,
        height: 860,
        format: "jpeg",
      },
      () => true,
    );

    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("codexhost:window-hidden-sustained"));
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);

    lateGate.resolve();
    await lateDraw;
    expect(lateBitmapClose).toHaveBeenCalledTimes(1);
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);

    // Restoring visibility and drawing a new frame repaints cleanly, then unmount releases backing store.
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));
    await presentation.draw(
      frameBuffer,
      {
        sequence: 4,
        generation: 3,
        width: 640,
        height: 860,
        format: "jpeg",
      },
      () => true,
    );
    expect(canvas.width).toBeGreaterThan(0);
    expect(canvas.height).toBeGreaterThan(0);

    unmount();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
    presentation.dispose();
  });

  it("decodes frames via a zero-copy typed view without ArrayBuffer.slice and zeroes canvas on direct dispose()", async () => {
    class FakeResizeObserver {
      observe(): void {}
      disconnect(): void {}
    }
    Object.defineProperty(globalThis, "ResizeObserver", {
      value: FakeResizeObserver,
      configurable: true,
      writable: true,
    });

    const receivedBlobs: Blob[] = [];
    Object.defineProperty(globalThis, "createImageBitmap", {
      value: vi.fn(async (source: ImageBitmapSource) => {
        if (source instanceof Blob) receivedBlobs.push(source);
        return {
          width: 640,
          height: 360,
          close: vi.fn(),
        };
      }),
      configurable: true,
      writable: true,
    });
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
    } as unknown as CanvasRenderingContext2D);

    const host = document.createElement("div");
    host.id = "remote-zero-copy-test";
    document.body.appendChild(host);

    const presentation = new RemotePresentation(() => {}, "Remote page");
    presentation.mount(host.id);
    const canvas = host.querySelector("canvas") as HTMLCanvasElement;

    const frameBuffer = new ArrayBuffer(SIDEBAR_BROWSER_FRAME_HEADER_BYTES + 4);
    const bytes = new Uint8Array(frameBuffer);
    bytes.set([0x89, 0x50, 0x4e, 0x47], SIDEBAR_BROWSER_FRAME_HEADER_BYTES);
    const sliceSpy = vi.spyOn(frameBuffer, "slice");

    await presentation.draw(
      frameBuffer,
      {
        sequence: 1,
        generation: 1,
        width: 640,
        height: 360,
        format: "png",
      },
      () => true,
    );

    expect(sliceSpy).not.toHaveBeenCalled();
    expect(receivedBlobs).toHaveLength(1);
    expect(receivedBlobs[0]?.type).toBe("image/png");
    expect(receivedBlobs[0]?.size).toBe(4);
    expect(canvas.width).toBe(640);
    expect(canvas.height).toBe(360);

    // Direct dispose() without calling unmount() still zeroes the canvas backing store.
    presentation.dispose();
    expect(canvas.width).toBe(0);
    expect(canvas.height).toBe(0);
  });

  it("gates infinite overlay animations in BrowserAgentOverlay.module.css with --dsh-anim-play-state", () => {
    const cssText = readFileSync(
      path.resolve(import.meta.dirname, "../src/client/view/BrowserAgentOverlay.module.css"),
      "utf8",
    );
    const auraBlock = cssText.match(/\.auraBloom\[data-active="true"\]\s*\{[^}]*\}/u)?.[0] ?? "";
    const degradedBlock = cssText.match(/\.degradedBeam::after\s*\{[^}]*\}/u)?.[0] ?? "";

    expect(auraBlock).toContain("animation-play-state: var(--dsh-anim-play-state, running);");
    expect(degradedBlock).toContain("animation-play-state: var(--dsh-anim-play-state, running);");
  });
});
