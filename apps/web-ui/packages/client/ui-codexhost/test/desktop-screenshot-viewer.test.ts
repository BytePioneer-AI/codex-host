// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DesktopScreenshotViewer } from "../src/client/DesktopScreenshotViewer.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FakeImage {
  naturalWidth = 1920;
  naturalHeight = 1080;
  onload: (() => void) | null = null;
  private _src = "";

  get src(): string {
    return this._src;
  }

  set src(value: string) {
    this._src = value;
    queueMicrotask(() => {
      this.onload?.();
    });
  }
}

function createFakeContext() {
  return {
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    rect: vi.fn(),
    stroke: vi.fn(),
    fill: vi.fn(),
    arc: vi.fn(),
    fillRect: vi.fn(),
    strokeRect: vi.fn(),
    strokeText: vi.fn(),
    fillText: vi.fn(),
    setLineDash: vi.fn(),
    strokeStyle: "",
    fillStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    font: "",
    textBaseline: "alphabetic",
    textAlign: "start",
  };
}

describe("DesktopScreenshotViewer canvas stability and unmount export cleanup", () => {
  const originalImage = globalThis.Image;
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(() => {
    if (root !== null) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    container?.remove();
    container = null;
    document.body.innerHTML = "";
    globalThis.Image = originalImage;
    globalThis.ResizeObserver = originalResizeObserver;
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
    vi.restoreAllMocks();
  });

  function setupEnvironment() {
    globalThis.Image = FakeImage as unknown as typeof Image;
    class FakeResizeObserver {
      constructor(private readonly callback: ResizeObserverCallback) {}
      observe(target: Element): void {
        Object.defineProperty(target, "clientWidth", { configurable: true, value: 960 });
        Object.defineProperty(target, "clientHeight", { configurable: true, value: 540 });
        vi.spyOn(target, "getBoundingClientRect").mockReturnValue({
          x: 0,
          y: 0,
          left: 0,
          top: 0,
          right: 960,
          bottom: 540,
          width: 960,
          height: 540,
          toJSON: () => ({}),
        } as DOMRect);
        this.callback([], this as unknown as ResizeObserver);
      }
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

    const ctx = createFakeContext();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      ctx as unknown as CanvasRenderingContext2D,
    );

    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    URL.createObjectURL = vi.fn(() => {
      const url = `blob:test-${String(createdUrls.length + 1)}`;
      createdUrls.push(url);
      return url;
    });
    URL.revokeObjectURL = vi.fn((url: string) => {
      revokedUrls.push(url);
    });

    return { ctx, createdUrls, revokedUrls };
  }

  async function mountViewer() {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(
        createElement(DesktopScreenshotViewer, {
          src: "blob:source-image",
          t: ((key: string) => key) as never,
          onClose: vi.fn(),
          onAttach: vi.fn(() => null),
          onSend: vi.fn(async () => null),
        }),
      );
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("does not reassign canvas width/height on zoom or drag redraws once sized for the bitmap", async () => {
    const { ctx } = setupEnvironment();
    await mountViewer();

    const canvas = document.body.querySelector("canvas");
    expect(canvas).not.toBeNull();
    expect(canvas!.width).toBe(1920);
    expect(canvas!.height).toBe(1080);

    let widthWrites = 0;
    let heightWrites = 0;
    let storedWidth = canvas!.width;
    let storedHeight = canvas!.height;
    Object.defineProperty(canvas!, "width", {
      configurable: true,
      get: () => storedWidth,
      set: (value: number) => {
        widthWrites += 1;
        storedWidth = value;
      },
    });
    Object.defineProperty(canvas!, "height", {
      configurable: true,
      get: () => storedHeight,
      set: (value: number) => {
        heightWrites += 1;
        storedHeight = value;
      },
    });

    const area = canvas!.parentElement!;
    area.setPointerCapture = vi.fn();

    // Trigger zoom redraws via wheel events.
    await act(async () => {
      area.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, clientX: 480, clientY: 270 }));
      area.dispatchEvent(new WheelEvent("wheel", { deltaY: -120, clientX: 480, clientY: 270 }));
    });

    // Enter crop mode and drag crop handle repeatedly.
    const cropButton = [...document.body.querySelectorAll("button")].find(
      (btn) => btn.textContent === "desktop.crop",
    );
    expect(cropButton).toBeDefined();
    await act(async () => {
      cropButton!.click();
    });
    await act(async () => {
      area.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, clientX: 480, clientY: 270 }),
      );
    });
    await act(async () => {
      area.dispatchEvent(
        new MouseEvent("pointermove", { bubbles: true, clientX: 520, clientY: 300 }),
      );
      area.dispatchEvent(
        new MouseEvent("pointermove", { bubbles: true, clientX: 560, clientY: 330 }),
      );
    });

    expect(widthWrites).toBe(0);
    expect(heightWrites).toBe(0);
    expect(ctx.clearRect).toHaveBeenCalled();
    expect(ctx.drawImage).toHaveBeenCalled();
  });

  it("ignores in-flight applyCrop and finish toBlob callbacks after unmount so no ObjectURL leaks", async () => {
    const { createdUrls, revokedUrls } = setupEnvironment();
    const pendingToBlob: BlobCallback[] = [];
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(function (cb) {
      pendingToBlob.push(cb);
    });

    // Path 1: applyCrop toBlob settles after unmount.
    await mountViewer();
    const cropButton = [...document.body.querySelectorAll("button")].find(
      (btn) => btn.textContent === "desktop.crop",
    );
    await act(async () => {
      cropButton!.click();
    });
    const cropDone = [...document.body.querySelectorAll("button")].find(
      (btn) => btn.textContent === "desktop.annotate.done",
    );
    await act(async () => {
      cropDone!.click();
    });
    expect(pendingToBlob).toHaveLength(1);

    await act(async () => {
      root!.unmount();
    });
    root = null;

    // Late toBlob callback fires after unmount.
    pendingToBlob.shift()!(new Blob(["crop"], { type: "image/png" }));
    expect(createdUrls.filter((u) => !revokedUrls.includes(u))).toEqual([]);

    // Path 2: annotation finish() toBlob settles after unmount.
    await mountViewer();
    const annotateButton = [...document.body.querySelectorAll("button")].find(
      (btn) => btn.textContent === "desktop.annotate",
    );
    await act(async () => {
      annotateButton!.click();
    });
    const area = document.body.querySelector("canvas")!.parentElement!;
    area.setPointerCapture = vi.fn();
    await act(async () => {
      area.dispatchEvent(
        new MouseEvent("pointerdown", { bubbles: true, clientX: 200, clientY: 200 }),
      );
    });
    await act(async () => {
      area.dispatchEvent(
        new MouseEvent("pointermove", { bubbles: true, clientX: 300, clientY: 260 }),
      );
    });
    await act(async () => {
      area.dispatchEvent(
        new MouseEvent("pointerup", { bubbles: true, clientX: 300, clientY: 260 }),
      );
    });
    const annotateDone = [...document.body.querySelectorAll("button")].find(
      (btn) => btn.textContent === "desktop.annotate.done",
    );
    await act(async () => {
      annotateDone!.click();
    });
    expect(pendingToBlob).toHaveLength(1);

    await act(async () => {
      root!.unmount();
    });
    root = null;

    pendingToBlob.shift()!(new Blob(["annotate"], { type: "image/png" }));
    expect(createdUrls.filter((u) => !revokedUrls.includes(u))).toEqual([]);
  });
});
