// @vitest-environment jsdom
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

  it("centers a fixed-aspect landscape frame vertically and enables framed presentation", () => {
    expect(computeStreamCanvasLayout(1280, 800, 640, 860)).toEqual({
      scale: 0.5,
      displayWidth: 640,
      displayHeight: 400,
      sourceWidth: 1280,
      sourceHeight: 800,
      offsetX: 0,
      offsetY: 230,
      framed: true,
    });
  });

  it("centers a portrait mobile preset both horizontally and vertically inside a desktop sidebar", () => {
    expect(computeStreamCanvasLayout(390, 844, 640, 900)).toEqual({
      scale: 1,
      displayWidth: 390,
      displayHeight: 844,
      sourceWidth: 390,
      sourceHeight: 844,
      offsetX: 125,
      offsetY: 28,
      framed: true,
    });
  });

  it("scales and centers a portrait preset horizontally when constrained by container height", () => {
    const layout = computeStreamCanvasLayout(390, 844, 640, 700);
    expect(layout.scale).toBeCloseTo(700 / 844, 6);
    expect(layout.displayHeight).toBe(700);
    expect(layout.displayWidth).toBe(323);
    expect(layout.offsetX).toBe(159);
    expect(layout.offsetY).toBe(0);
    expect(layout.framed).toBe(true);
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

    // Canvas CSS placement and streamMetrics match to the exact pixel.
    expect(canvas.dataset.framed).toBe("true");
    expect(canvas.style.width).toBe("640px");
    expect(canvas.style.height).toBe("400px");
    expect(canvas.style.left).toBe("0px");
    expect(canvas.style.top).toBe("230px");
    const latestMetrics = metricsHistory.at(-1);
    expect(latestMetrics).toEqual({
      scale: 0.5,
      displayWidth: 640,
      displayHeight: 400,
      sourceWidth: 1280,
      sourceHeight: 800,
      offsetX: 0,
      offsetY: 230,
    });

    // Mock the centered canvas bounding rect (root left=100, top=50 + offsetY=230 => top=280).
    vi.spyOn(canvas, "getBoundingClientRect").mockReturnValue({
      x: 100,
      y: 280,
      left: 100,
      top: 280,
      right: 740,
      bottom: 680,
      width: 640,
      height: 400,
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
        clientX: 420, // 100 + 320 => 320 / 640 * 1280 = 640
        clientY: 480, // 280 + 200 => 200 / 400 * 800 = 400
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

    // Switching to a full-fill frame removes the device frame and resets offsets to (0, 0).
    await presentation.draw(
      frameBuffer,
      {
        sequence: 2,
        generation: 2,
        width: 640,
        height: 860,
        format: "jpeg",
      },
      () => true,
    );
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
});
