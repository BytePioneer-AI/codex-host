import { afterEach, describe, expect, it, vi } from "vitest";
import { markPreOptimizedImageFile } from "@deepseek-ai/dsh-client-ui-primitives";
import { isPreparablePhotoType, preparePhoto } from "../src/client/prepare-photo.ts";

interface CanvasCall {
  readonly width: number;
  readonly height: number;
  readonly type: string;
  readonly quality: number | undefined;
}

function installCanvasEnvironment(options: {
  readonly bitmapWidth: number;
  readonly bitmapHeight: number;
  readonly encode: (call: CanvasCall) => Blob | null | Promise<Blob | null>;
}) {
  const close = vi.fn();
  const drawImage = vi.fn();
  const calls: CanvasCall[] = [];
  const canvases: Array<{ width: number; height: number }> = [];

  const createImageBitmapMock = vi.fn(async () => ({
    width: options.bitmapWidth,
    height: options.bitmapHeight,
    close,
  }));

  class FakeOffscreenCanvas {
    constructor(
      public width: number,
      public height: number,
    ) {
      canvases.push(this);
    }

    getContext(kind: string) {
      return kind === "2d" ? { drawImage } : null;
    }

    async convertToBlob(opts?: { type?: string; quality?: number }): Promise<Blob> {
      const call: CanvasCall = {
        width: this.width,
        height: this.height,
        type: opts?.type ?? "image/png",
        quality: opts?.quality,
      };
      calls.push(call);
      const blob = await options.encode(call);
      if (blob === null) throw new Error("encode failed");
      return blob;
    }
  }

  vi.stubGlobal("createImageBitmap", createImageBitmapMock);
  vi.stubGlobal("OffscreenCanvas", FakeOffscreenCanvas);
  return { close, drawImage, calls, canvases, createImageBitmapMock };
}

function makeFile(name: string, type: string, bytes: number, lastModified = 1_700_000_000_000) {
  return new File([new Uint8Array(bytes)], name, { type, lastModified });
}

describe("preparePhoto", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("recognizes jpeg, webp, and png while leaving gif and non-images untouched", async () => {
    expect(isPreparablePhotoType("image/png")).toBe(true);
    expect(isPreparablePhotoType("image/jpeg")).toBe(true);
    expect(isPreparablePhotoType("image/webp")).toBe(true);
    expect(isPreparablePhotoType("image/gif")).toBe(false);
    expect(isPreparablePhotoType("application/pdf")).toBe(false);

    const env = installCanvasEnvironment({
      bitmapWidth: 4000,
      bitmapHeight: 3000,
      encode: () => new Blob([new Uint8Array(100)], { type: "image/webp" }),
    });
    const gif = makeFile("anim.gif", "image/gif", 2 * 1024 * 1024);
    expect(await preparePhoto(gif)).toBe(gif);
    expect(env.createImageBitmapMock).not.toHaveBeenCalled();
  });

  it("skips re-decoding and re-encoding files already optimized by the image annotator", async () => {
    const env = installCanvasEnvironment({
      bitmapWidth: 3424,
      bitmapHeight: 1926,
      encode: () => new Blob([new Uint8Array(100)], { type: "image/webp" }),
    });
    const annotated = markPreOptimizedImageFile(
      makeFile("shot-annotated.png", "image/png", 5 * 1024 * 1024),
    );
    expect(await preparePhoto(annotated)).toBe(annotated);
    expect(env.createImageBitmapMock).not.toHaveBeenCalled();
    expect(env.calls).toEqual([]);
  });

  it("keeps 2K and tall PNG screenshots within the 6.6MP / 4 MiB clarity budget untouched", async () => {
    const env2k = installCanvasEnvironment({
      bitmapWidth: 2560,
      bitmapHeight: 1440,
      encode: () => new Blob([new Uint8Array(100)], { type: "image/webp" }),
    });
    const screen2k = makeFile("screen-2k.png", "image/png", 2 * 1024 * 1024);
    expect(await preparePhoto(screen2k)).toBe(screen2k);
    expect(env2k.calls).toEqual([]);
    expect(env2k.close).toHaveBeenCalledTimes(1);

    const envTall = installCanvasEnvironment({
      bitmapWidth: 1440,
      bitmapHeight: 4500,
      encode: () => new Blob([new Uint8Array(100)], { type: "image/webp" }),
    });
    const tallPng = makeFile("long-page.png", "image/png", 3 * 1024 * 1024);
    expect(await preparePhoto(tallPng)).toBe(tallPng);
    expect(envTall.calls).toEqual([]);
    expect(envTall.close).toHaveBeenCalledTimes(1);
  });

  it("area-scales 4K PNG screenshots into the 6.6MP budget and encodes to high-clarity WebP", async () => {
    const env = installCanvasEnvironment({
      bitmapWidth: 3840,
      bitmapHeight: 2160,
      encode: ({ type }) => new Blob([new Uint8Array(520 * 1024)], { type }),
    });
    const retinaPng = makeFile("Screenshot 4K.png", "image/png", 6 * 1024 * 1024, 123456);
    const result = await preparePhoto(retinaPng);

    const expectedScale = Math.sqrt(6_600_000 / (3840 * 2160));
    expect(result).not.toBe(retinaPng);
    expect(result.type).toBe("image/webp");
    expect(result.name).toBe("Screenshot 4K.webp");
    expect(result.size).toBe(520 * 1024);
    expect(result.lastModified).toBe(123456);
    expect(env.calls).toEqual([
      {
        width: Math.round(3840 * expectedScale),
        height: Math.round(2160 * expectedScale),
        type: "image/webp",
        quality: 0.94,
      },
    ]);
    expect(env.close).toHaveBeenCalledTimes(1);
  });

  it("compresses dense PNGs over 4 MiB without downscaling when dimensions fit the pixel budget", async () => {
    const env = installCanvasEnvironment({
      bitmapWidth: 2560,
      bitmapHeight: 1440,
      encode: ({ type }) => new Blob([new Uint8Array(600 * 1024)], { type }),
    });
    const heavyPng = makeFile("dense.png", "image/png", 5 * 1024 * 1024);
    const result = await preparePhoto(heavyPng);

    expect(result.type).toBe("image/webp");
    expect(result.name).toBe("dense.webp");
    expect(result.size).toBe(600 * 1024);
    expect(env.calls[0]).toMatchObject({
      width: 2560,
      height: 1440,
      type: "image/webp",
      quality: 0.94,
    });
  });

  it("falls back to scaled PNG when WebP encoding is unsupported and scaled PNG is smaller", async () => {
    const env = installCanvasEnvironment({
      bitmapWidth: 4096,
      bitmapHeight: 2048,
      encode: () => new Blob([new Uint8Array(900 * 1024)], { type: "image/png" }),
    });
    const hugePng = makeFile("retina.png", "image/png", 5 * 1024 * 1024, 9876);
    const result = await preparePhoto(hugePng);

    const expectedScale = Math.sqrt(6_600_000 / (4096 * 2048));
    expect(result).not.toBe(hugePng);
    expect(result.type).toBe("image/png");
    expect(result.name).toBe("retina.png");
    expect(result.size).toBe(900 * 1024);
    expect(result.lastModified).toBe(9876);
    expect(env.calls).toHaveLength(1);
    expect(env.calls[0]).toMatchObject({
      width: Math.round(4096 * expectedScale),
      height: Math.round(2048 * expectedScale),
      type: "image/webp",
    });
  });

  it("retains the original PNG when converted output is not smaller or encoding fails", async () => {
    installCanvasEnvironment({
      bitmapWidth: 3840,
      bitmapHeight: 2160,
      encode: ({ type }) => new Blob([new Uint8Array(6 * 1024 * 1024)], { type }),
    });
    const png = makeFile("already-compact.png", "image/png", 5 * 1024 * 1024);
    expect(await preparePhoto(png)).toBe(png);

    installCanvasEnvironment({
      bitmapWidth: 3840,
      bitmapHeight: 2160,
      encode: () => null,
    });
    expect(await preparePhoto(png)).toBe(png);
  });

  it("preserves high-clarity JPEG compression behavior for oversized camera photos", async () => {
    const env = installCanvasEnvironment({
      bitmapWidth: 4000,
      bitmapHeight: 3000,
      encode: ({ type }) => new Blob([new Uint8Array(400 * 1024)], { type }),
    });
    const photo = makeFile("camera.jpeg", "image/jpeg", 5 * 1024 * 1024);
    const result = await preparePhoto(photo);

    const expectedScale = Math.sqrt(6_600_000 / (4000 * 3000));
    expect(result.type).toBe("image/jpeg");
    expect(result.name).toBe("camera.jpg");
    expect(result.size).toBe(400 * 1024);
    expect(env.calls).toEqual([
      {
        width: Math.round(4000 * expectedScale),
        height: Math.round(3000 * expectedScale),
        type: "image/jpeg",
        quality: 0.92,
      },
    ]);
    expect(env.canvases).toHaveLength(1);
    expect(env.canvases[0]).toMatchObject({ width: 0, height: 0 });
  });

  it("keeps alpha-preserving WebP/PNG encoding when scaling high-resolution WebP images", async () => {
    const env = installCanvasEnvironment({
      bitmapWidth: 4000,
      bitmapHeight: 3000,
      encode: ({ type }) => new Blob([new Uint8Array(300 * 1024)], { type }),
    });
    const highResWebp = makeFile("sticker-12mp.webp", "image/webp", 1024 * 1024);
    const result = await preparePhoto(highResWebp);
    expect(result.type).toBe("image/webp");
    expect(result.name).toBe("sticker-12mp.webp");
    expect(env.calls[0]).toMatchObject({ type: "image/webp", quality: 0.94 });

    const fallbackEnv = installCanvasEnvironment({
      bitmapWidth: 4000,
      bitmapHeight: 3000,
      encode: () => new Blob([new Uint8Array(300 * 1024)], { type: "image/png" }),
    });
    const fallbackResult = await preparePhoto(highResWebp);
    expect(fallbackResult.type).toBe("image/png");
    expect(fallbackResult.name).toBe("sticker-12mp.png");
    expect(fallbackEnv.calls[0]).toMatchObject({ type: "image/webp", quality: 0.94 });
  });

  it("zeros canvas dimensions in finally even when encoding fails", async () => {
    const env = installCanvasEnvironment({
      bitmapWidth: 4000,
      bitmapHeight: 3000,
      encode: () => null,
    });
    const photo = makeFile("fail.jpeg", "image/jpeg", 5 * 1024 * 1024);
    expect(await preparePhoto(photo)).toBe(photo);
    expect(env.canvases).toHaveLength(1);
    expect(env.canvases[0]).toMatchObject({ width: 0, height: 0 });
    expect(env.close).toHaveBeenCalledTimes(1);
  });
});
