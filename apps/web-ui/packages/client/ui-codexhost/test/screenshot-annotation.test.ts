import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DESKTOP_SCREENSHOT_ERRORS,
  isDesktopScreenshotError,
  isValidDesktopDisplayId,
  parseDesktopScreenshotDisplaysResponse,
  type DesktopScreenshotDisplay,
} from "@codexhost/shared-contracts/desktop-screenshot";
import { DesktopScreenshot } from "../src/client/desktop-screenshot.ts";
import { en, zh } from "../src/client/locales.ts";
import {
  canvasExportDimensions,
  clampImagePoint,
  clientToImagePoint,
  cropBetween,
  drawAnnotation,
  fontSizeFor,
  hitCrop,
  moveCrop,
  normalizedCropExportRect,
  oppositeCorner,
  placeTextAnchor,
  screenToLocal,
  strokeWidthFor,
} from "../src/client/screenshot-annotation.ts";

function fakeCanvasContext() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const record =
    (method: string) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
    };
  const context = {
    strokeStyle: "",
    fillStyle: "",
    lineWidth: 1,
    lineCap: "butt",
    lineJoin: "miter",
    font: "",
    textBaseline: "alphabetic",
    textAlign: "start",
    save: record("save"),
    restore: record("restore"),
    beginPath: record("beginPath"),
    moveTo: record("moveTo"),
    lineTo: record("lineTo"),
    rect: record("rect"),
    stroke: record("stroke"),
    fill: record("fill"),
    arc: record("arc"),
    strokeText: record("strokeText"),
    fillText: record("fillText"),
  } as unknown as CanvasRenderingContext2D;
  return { context, calls };
}

describe("screenshot-annotation coordinate and export geometry", () => {
  it("maps screen offsets across 0, 90, and 270 degree stage rotations", () => {
    expect(screenToLocal(30, -10, 0)).toEqual({ x: 30, y: -10 });
    expect(screenToLocal(30, -10, 90)).toEqual({ x: -10, y: -30 });
    expect(screenToLocal(30, -10, 270)).toEqual({ x: 10, y: 30 });
  });

  it("converts client pointer positions into clamped natural image pixels with zoom, pan, and rotation", () => {
    const rect = { left: 100, top: 50, width: 400, height: 200 };
    const bounds = { width: 2000, height: 1000 };
    // Center of rect maps to center of image when pan is zero.
    expect(
      clientToImagePoint({
        clientX: 300,
        clientY: 150,
        rect,
        rotation: 0,
        pan: { x: 0, y: 0 },
        zoom: 1,
        scale: 0.2,
        bounds,
      }),
    ).toEqual({ x: 1000, y: 500 });

    // With 2x zoom and pan offset (40, -20), client offset (+60, +20) from center:
    // local = (60, 20), (local - pan) / (zoom * scale) = ((20) / 0.4, (40) / 0.4) = (50, 100).
    expect(
      clientToImagePoint({
        clientX: 360,
        clientY: 170,
        rect,
        rotation: 0,
        pan: { x: 40, y: -20 },
        zoom: 2,
        scale: 0.2,
        bounds,
      }),
    ).toEqual({ x: 1050, y: 600 });

    // 90-degree clockwise rotation: screen (+40, +20) => local (+20, -40) => image (+100, -200) at scale 0.2.
    expect(
      clientToImagePoint({
        clientX: 340,
        clientY: 170,
        rect,
        rotation: 90,
        pan: { x: 0, y: 0 },
        zoom: 1,
        scale: 0.2,
        bounds,
      }),
    ).toEqual({ x: 1100, y: 300 });

    // Out-of-bounds pointers clamp cleanly to [0, width] x [0, height].
    expect(
      clientToImagePoint({
        clientX: 2000,
        clientY: -500,
        rect,
        rotation: 0,
        pan: { x: 0, y: 0 },
        zoom: 1,
        scale: 0.2,
        bounds,
      }),
    ).toEqual({ x: 2000, y: 0 });

    expect(
      clientToImagePoint({
        clientX: 300,
        clientY: 150,
        rect,
        rotation: 0,
        pan: { x: 0, y: 0 },
        zoom: 1,
        scale: 0,
        bounds,
      }),
    ).toBeUndefined();
  });

  it("computes bounded crop rectangles, corner hits, drags, and integer export rects", () => {
    const bounds = { width: 1920, height: 1080 };
    expect(clampImagePoint({ x: -20, y: 2000 }, bounds)).toEqual({ x: 0, y: 1080 });

    const crop = cropBetween({ x: 500, y: 400 }, { x: 100, y: 200 }, bounds);
    expect(crop).toEqual({ x: 100, y: 200, width: 400, height: 200 });
    expect(hitCrop(crop, { x: 105, y: 205 }, 10)).toBe("tl");
    expect(hitCrop(crop, { x: 495, y: 205 }, 10)).toBe("tr");
    expect(hitCrop(crop, { x: 105, y: 395 }, 10)).toBe("bl");
    expect(hitCrop(crop, { x: 495, y: 395 }, 10)).toBe("br");
    expect(hitCrop(crop, { x: 250, y: 300 }, 10)).toBe("inside");
    expect(hitCrop(crop, { x: 20, y: 20 }, 10)).toBeUndefined();

    expect(oppositeCorner(crop, "tl")).toEqual({ x: 500, y: 400 });
    expect(oppositeCorner(crop, "br")).toEqual({ x: 100, y: 200 });

    expect(moveCrop(crop, 2000, -500, bounds)).toEqual({
      x: 1520,
      y: 0,
      width: 400,
      height: 200,
    });

    expect(
      normalizedCropExportRect({ x: 100.4, y: 200.6, width: 399.6, height: 199.4 }, bounds),
    ).toEqual({ x: 100, y: 201, width: 400, height: 199 });

    expect(
      normalizedCropExportRect({ x: 1919.8, y: 1079.9, width: 50, height: 50 }, bounds),
    ).toEqual({ x: 1919, y: 1079, width: 1, height: 1 });

    // Natural Retina pixel sizes remain exact at factor 1, and scale cleanly when DPR scaling is requested.
    expect(canvasExportDimensions(3024, 1964)).toEqual({ width: 3024, height: 1964 });
    expect(canvasExportDimensions(1512, 982, 2)).toEqual({ width: 3024, height: 1964 });
    expect(canvasExportDimensions(0.2, 0.2, -1)).toEqual({ width: 1, height: 1 });
  });

  it("scales stroke/font sizes and renders pen, rect, arrow, and multi-line text annotations", () => {
    expect(strokeWidthFor(800)).toBe(4);
    expect(strokeWidthFor(3840)).toBe(15);
    expect(fontSizeFor(800)).toBe(20);
    expect(fontSizeFor(3840)).toBe(85);

    const { context, calls } = fakeCanvasContext();
    drawAnnotation(
      context,
      {
        tool: "rect",
        color: "#ff3b30",
        points: [
          { x: 100, y: 200 },
          { x: 50, y: 80 },
        ],
      },
      6,
    );
    expect(
      calls.some((call) => call.method === "rect" && call.args.join(",") === "50,80,50,120"),
    ).toBe(true);

    calls.length = 0;
    drawAnnotation(
      context,
      {
        tool: "text",
        color: "#ffcc00",
        points: [{ x: 120, y: 240 }],
        text: "Fix button\nCheck padding",
      },
      8,
    );
    const fillTexts = calls.filter((call) => call.method === "fillText");
    const strokeTexts = calls.filter((call) => call.method === "strokeText");
    expect(fillTexts).toHaveLength(2);
    expect(strokeTexts).toHaveLength(2);
    expect(fillTexts[0]?.args[0]).toBe("Fix button");
    expect(fillTexts[1]?.args[0]).toBe("Check padding");
    expect((fillTexts[1]?.args[2] as number) > (fillTexts[0]?.args[2] as number)).toBe(true);

    calls.length = 0;
    drawAnnotation(
      context,
      {
        tool: "text",
        color: "#ffcc00",
        points: [{ x: 10, y: 10 }],
        text: "   ",
      },
      8,
    );
    expect(calls.filter((call) => call.method === "fillText")).toHaveLength(0);
  });
  it("keeps typed text when the text anchor moves and starts empty on the first tap", () => {
    const first = placeTextAnchor(undefined, { x: 10, y: 20 });
    expect(first).toEqual({ point: { x: 10, y: 20 }, text: "" });
    const moved = placeTextAnchor({ point: { x: 10, y: 20 }, text: "导出失败" }, { x: 300, y: 40 });
    expect(moved).toEqual({ point: { x: 300, y: 40 }, text: "导出失败" });
  });
});

describe("desktop screenshot contracts, locales, and multi-display selection flow", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("keeps desktop screenshot error codes aligned with shared contracts and zh/en locales", () => {
    expect(isDesktopScreenshotError("invalid-display")).toBe(true);
    expect(isValidDesktopDisplayId("0")).toBe(true);
    expect(isValidDesktopDisplayId("69733382")).toBe(true);
    expect(isValidDesktopDisplayId("4294967295")).toBe(true);
    for (const invalid of ["", "01", "-1", "4294967296", "1;rm", "../x", 42]) {
      expect(isValidDesktopDisplayId(invalid)).toBe(false);
    }

    const parsed = parseDesktopScreenshotDisplaysResponse({
      displays: [{ id: "1", name: "Main", width: 1920, height: 1080, isPrimary: true }],
    });
    expect(parsed?.displays).toHaveLength(1);
    expect(parseDesktopScreenshotDisplaysResponse({ displays: [{ id: "bad" }] })).toBeUndefined();

    for (const code of DESKTOP_SCREENSHOT_ERRORS) {
      const key = `desktop.error.${code}` as keyof typeof en;
      expect(en[key]).toBeTruthy();
      expect(zh[key]).toBeTruthy();
    }
  });

  it("captures immediately for a single display and opens the display picker when multiple displays exist", async () => {
    const createUrl = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:screenshot-1");
    const revokeUrl = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const primary: DesktopScreenshotDisplay = {
      id: "1",
      name: "Built-in Retina Display",
      width: 1512,
      height: 982,
      isPrimary: true,
    };
    const external: DesktopScreenshotDisplay = {
      id: "69733382",
      name: "Studio Display",
      width: 2560,
      height: 1440,
      isPrimary: false,
    };

    const singleCapture = vi.fn(async () => ({
      image: new Blob(["png"], { type: "image/png" }),
      capturedAt: "2026-12-01T12:00:00.000Z",
    }));
    const single = new DesktopScreenshot(singleCapture, async () => [primary]);
    await single.requestCapture("session-1");
    expect(single.getSnapshot().displays).toBeUndefined();
    expect(single.getSnapshot().image?.display).toEqual(primary);
    expect(singleCapture).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      expect.any(Function),
      undefined,
    );
    single.close();

    const multiCapture = vi.fn(async () => ({
      image: new Blob(["png"], { type: "image/png" }),
      capturedAt: "2026-12-01T12:01:00.000Z",
    }));
    const multi = new DesktopScreenshot(multiCapture, async () => [primary, external]);
    await multi.requestCapture("session-2");
    expect(multi.getSnapshot().displays).toEqual([primary, external]);
    expect(multiCapture).not.toHaveBeenCalled();

    await multi.pickDisplay("session-2", external);
    expect(multi.getSnapshot().displays).toBeUndefined();
    expect(multi.getSnapshot().image?.display).toEqual(external);
    expect(multiCapture).toHaveBeenCalledWith(
      expect.any(AbortSignal),
      expect.any(Function),
      "69733382",
    );
    multi.close();

    expect(createUrl).toHaveBeenCalledTimes(2);
    expect(revokeUrl).toHaveBeenCalledTimes(2);
  });
  it("re-lists displays when retrying after the list failed, and reuses the chosen display after a capture failure", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:screenshot-retry");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const primary: DesktopScreenshotDisplay = {
      id: "1",
      name: "Built-in Retina Display",
      width: 1512,
      height: 982,
      isPrimary: true,
    };
    const external: DesktopScreenshotDisplay = {
      id: "2",
      name: "External Display",
      width: 2560,
      height: 1440,
      isPrimary: false,
    };
    const listDisplays = vi
      .fn<(signal: AbortSignal) => Promise<readonly DesktopScreenshotDisplay[]>>()
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValue([primary, external]);
    const capture = vi
      .fn()
      .mockRejectedValueOnce(new Error("capture-failed"))
      .mockResolvedValue({
        image: new Blob(["png"], { type: "image/png" }),
        capturedAt: "2026-12-01T12:02:00.000Z",
      });
    const screenshot = new DesktopScreenshot(capture, listDisplays);

    await screenshot.requestCapture("session-3");
    expect(screenshot.getSnapshot().error).toBe("unavailable");

    // The floating bubble retries with refresh(); no display was chosen yet, so the picker shows.
    await screenshot.refresh("session-3");
    expect(screenshot.getSnapshot()).toMatchObject({
      displays: [primary, external],
      image: undefined,
      error: undefined,
    });

    await screenshot.pickDisplay("session-3", external);
    expect(screenshot.getSnapshot().error).toBe("capture-failed");

    // After a chosen display fails, the retry captures that display again without the picker.
    await screenshot.refresh("session-3");
    expect(capture).toHaveBeenLastCalledWith(expect.any(AbortSignal), expect.any(Function), "2");
    expect(screenshot.getSnapshot()).toMatchObject({
      displays: undefined,
      error: undefined,
      image: { display: external },
    });
    screenshot.close();
  });
});
