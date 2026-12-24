// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost:4400/" }
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BoundedImageDecodeQueue,
  ControlledImageThumbnailCache,
  ImageLightboxGalleryProvider,
  MarkdownDelegateProvider,
  MarkdownText,
  clearControlledImageThumbnailCache,
  downsampleImageBlob,
  isAnimatedImageHeader,
  isControlledSameOriginImageUrl,
  resetControlledImageViewportObservers,
  sharedControlledImageThumbnailCache,
  type LightboxGalleryEntry,
  type MarkdownLabels,
} from "../src/index.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function buildMinimalPngHeader(includeAcTl: boolean): Uint8Array {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const ihdr = [
    0x00,
    0x00,
    0x00,
    0x0d, // length 13
    0x49,
    0x48,
    0x44,
    0x52, // IHDR
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    1,
    8,
    6,
    0,
    0,
    0,
    0,
    0,
    0,
    0, // crc
  ];
  const actl = includeAcTl
    ? [
        0x00,
        0x00,
        0x00,
        0x08, // length 8
        0x61,
        0x63,
        0x54,
        0x4c, // acTL
        0,
        0,
        0,
        2,
        0,
        0,
        0,
        0,
        0,
        0,
        0,
        0, // crc
      ]
    : [];
  const idat = [
    0x00,
    0x00,
    0x00,
    0x00, // length 0
    0x49,
    0x44,
    0x41,
    0x54, // IDAT
    0,
    0,
    0,
    0, // crc
  ];
  return new Uint8Array([...signature, ...ihdr, ...actl, ...idat]);
}

function buildMinimalWebpHeader(animated: boolean): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  bytes[20] = animated ? 0x02 : 0x00;
  return bytes;
}

interface MockIntersectionEntry {
  readonly target: Element;
  readonly isIntersecting: boolean;
}

function installMockIntersectionObserver() {
  const observed = new Set<Element>();
  let callback: ((entries: IntersectionObserverEntry[]) => void) | null = null;
  class MockIntersectionObserver {
    constructor(cb: (entries: IntersectionObserverEntry[]) => void) {
      callback = cb;
    }
    observe(el: Element) {
      observed.add(el);
    }
    unobserve(el: Element) {
      observed.delete(el);
    }
    disconnect() {
      observed.clear();
    }
  }
  vi.stubGlobal("IntersectionObserver", MockIntersectionObserver);
  return {
    observed,
    emit(entries: readonly MockIntersectionEntry[]) {
      callback?.(entries as unknown as IntersectionObserverEntry[]);
    },
  };
}

function stubCanvasAndBitmap(
  options: {
    readonly width?: number;
    readonly height?: number;
    readonly webpMode?: "ok" | "silent-png" | "throw";
    readonly onBitmapCreated?: (opts?: ImageBitmapOptions) => void;
    readonly onBitmapClosed?: () => void;
    readonly deferDecode?: () => Promise<void>;
  } = {},
) {
  const width = options.width ?? 2000;
  const height = options.height ?? 1200;
  const webpMode = options.webpMode ?? "ok";
  const drawn: Array<{ width: number; height: number }> = [];

  const createImageBitmapMock = vi.fn(
    async (_source: ImageBitmapSource, opts?: ImageBitmapOptions) => {
      options.onBitmapCreated?.(opts);
      if (options.deferDecode) await options.deferDecode();
      const w = opts?.resizeWidth ?? width;
      const h = Math.max(1, Math.round((height * w) / width));
      return {
        width: w,
        height: h,
        close: () => {
          options.onBitmapClosed?.();
        },
      } as ImageBitmap;
    },
  );

  class MockOffscreenCanvas {
    constructor(
      readonly width: number,
      readonly height: number,
    ) {}
    getContext(kind: string) {
      if (kind !== "2d") return null;
      return {
        drawImage: (_img: unknown, _x: number, _y: number, w: number, h: number) => {
          drawn.push({ width: w, height: h });
        },
      };
    }
    async convertToBlob(encodeOpts?: ImageEncodeOptions): Promise<Blob> {
      if (encodeOpts?.type === "image/webp") {
        if (webpMode === "throw") throw new Error("webp unsupported");
        if (webpMode === "silent-png") {
          return new Blob([new Uint8Array(90)], { type: "image/png" });
        }
        return new Blob([new Uint8Array(110)], { type: "image/webp" });
      }
      if (encodeOpts?.type === "image/png") {
        return new Blob([new Uint8Array(130)], { type: "image/png" });
      }
      return new Blob([new Uint8Array(150)], { type: "image/jpeg" });
    }
  }

  vi.stubGlobal("createImageBitmap", createImageBitmapMock);
  vi.stubGlobal("OffscreenCanvas", MockOffscreenCanvas);
  return { createImageBitmapMock, drawn };
}

const markdownLabels: MarkdownLabels = {
  code: { copyLabel: "Copy", copiedLabel: "Copied" },
  footnotes: "Footnotes",
};

const previewLabels = {
  open: "Open image",
  loading: "Loading image",
  failed: "Failed to load",
  dialog: "Image preview",
  close: "Close",
};

describe("BoundedImageDecodeQueue & browser-safe downsampling", () => {
  afterEach(() => {
    clearControlledImageThumbnailCache();
    sharedControlledImageThumbnailCache.configureLimits();
    resetControlledImageViewportObservers();
    delete (globalThis as { __CODEXHOST_RELAY_V2__?: unknown }).__CODEXHOST_RELAY_V2__;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("enforces desktop (2) and mobile (1) concurrency limits, pixel budgets, raw-byte gating, and AbortSignal cancellation", async () => {
    const queue = new BoundedImageDecodeQueue({
      maxConcurrency: 2,
      maxConcurrentPixels: 5_000_000,
      maxQueuedRawBytes: 1_000,
    });

    let active = 0;
    let maxActive = 0;
    const resolvers: Array<() => void> = [];
    const runTask = () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      return new Promise<string>((resolve) => {
        resolvers.push(() => {
          active -= 1;
          resolve("ok");
        });
      });
    };

    // Task 1 uses 4M pixels; Task 2 uses 4M pixels -> pixel budget (5M) keeps Task 2 queued until Task 1 finishes.
    const p1 = queue.schedule(runTask, { width: 2000, height: 2000, rawBytes: 600 });
    const p2 = queue.schedule(runTask, { width: 2000, height: 2000, rawBytes: 600 });
    // Task 3 uses small 500x500 (0.25M pixels) -> fits concurrently alongside Task 1 (total 4.25M <= 5M).
    const p3 = queue.schedule(runTask, { width: 500, height: 500, rawBytes: 200 });
    // Task 4 is aborted while waiting in queue.
    const abortCtrl = new AbortController();
    const p4 = queue.schedule(runTask, {
      width: 500,
      height: 500,
      rawBytes: 200,
      signal: abortCtrl.signal,
    });

    expect(active).toBe(2);
    expect(maxActive).toBe(2);
    abortCtrl.abort();
    await expect(p4).rejects.toMatchObject({ name: "AbortError" });

    // Pending raw-byte budget waiter blocks while queuedRawBytes + reservedRawBytes exceeds cap.
    let budgetAcquired = false;
    const budgetPromise = queue.acquireRawByteBudget(800).then((release) => {
      budgetAcquired = true;
      return release;
    });
    await Promise.resolve();
    expect(budgetAcquired).toBe(false);

    resolvers.shift()?.();
    resolvers.shift()?.();
    await Promise.all([p1, p3]);
    await vi.waitFor(() => expect(resolvers.length).toBe(1));
    resolvers.shift()?.();
    await expect(p2).resolves.toBe("ok");

    const releaseBudget = await budgetPromise;
    expect(budgetAcquired).toBe(true);
    releaseBudget();

    // Auto-detect mobile (coarse pointer / narrow viewport) caps concurrency at 1.
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({ matches: query.includes("pointer: coarse") })),
    );
    const mobileQueue = new BoundedImageDecodeQueue();
    expect(mobileQueue.stats().maxConcurrency).toBe(1);
  });

  it("skips animated GIF/APNG/WebP and SVG, preserves alpha PNG fallback, and always closes ImageBitmap on abort", async () => {
    expect(isAnimatedImageHeader(buildMinimalPngHeader(true), "image/png")).toBe(true);
    expect(isAnimatedImageHeader(buildMinimalPngHeader(false), "image/png")).toBe(false);
    expect(isAnimatedImageHeader(buildMinimalWebpHeader(true), "image/webp")).toBe(true);
    expect(isAnimatedImageHeader(buildMinimalWebpHeader(false), "image/webp")).toBe(false);

    let closes = 0;
    const { createImageBitmapMock } = stubCanvasAndBitmap({
      webpMode: "throw",
      onBitmapClosed: () => {
        closes += 1;
      },
    });

    // APNG and animated WebP skip createImageBitmap completely.
    const apngBlob = new Blob([buildMinimalPngHeader(true)], { type: "image/png" });
    const apngResult = await downsampleImageBlob(apngBlob, { targetMaxEdgePx: 480 });
    expect(apngResult.isOriginal).toBe(true);
    expect(createImageBitmapMock).not.toHaveBeenCalled();

    const animWebpBlob = new Blob([buildMinimalWebpHeader(true)], { type: "image/webp" });
    const animWebpResult = await downsampleImageBlob(animWebpBlob, { targetMaxEdgePx: 480 });
    expect(animWebpResult.isOriginal).toBe(true);
    expect(createImageBitmapMock).not.toHaveBeenCalled();

    // SVG and GIF also skip decode.
    const svgResult = await downsampleImageBlob(new Blob(["<svg/>"], { type: "image/svg+xml" }), {
      targetMaxEdgePx: 480,
    });
    expect(svgResult.isOriginal).toBe(true);

    // Static PNG with WebP encoder failing falls back to PNG (preserves transparency, never forces JPEG).
    const staticPng = new Blob([buildMinimalPngHeader(false)], { type: "image/png" });
    const pngResult = await downsampleImageBlob(staticPng, {
      targetMaxEdgePx: 480,
      knownWidth: 2000,
      knownHeight: 1200,
    });
    expect(pngResult.isOriginal).toBe(false);
    expect(pngResult.blob.type).toBe("image/png");
    expect(closes).toBe(1);

    // Aborting mid-decode discards late result and still closes ImageBitmap in finally.
    const decodeStarted = Promise.withResolvers<void>();
    const decodeGate = Promise.withResolvers<void>();
    let abortCloses = 0;
    stubCanvasAndBitmap({
      onBitmapCreated: () => {
        decodeStarted.resolve();
      },
      deferDecode: () => decodeGate.promise,
      onBitmapClosed: () => {
        abortCloses += 1;
      },
    });
    const controller = new AbortController();
    const pending = downsampleImageBlob(staticPng, {
      targetMaxEdgePx: 480,
      knownWidth: 2000,
      knownHeight: 1200,
      signal: controller.signal,
    });
    await decodeStarted.promise;
    controller.abort();
    decodeGate.resolve();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(abortCloses).toBe(1);
  });

  it("protects active thumbnail ObjectURL leases from premature LRU or host-switch revocation and deduplicates in-flight fetches", async () => {
    let seq = 0;
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:ctrl-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
    try {
      stubCanvasAndBitmap({ width: 2400, height: 1600 });

      const deferred = Promise.withResolvers<Response>();
      const fetchMock = vi.fn((input: string) => {
        if (input.includes("first.png")) return deferred.promise;
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "image/png", etag: '"v2"' }),
          blob: async () => new Blob([buildMinimalPngHeader(false)], { type: "image/png" }),
        } as unknown as Response);
      });
      vi.stubGlobal("fetch", fetchMock);

      const cache = new ControlledImageThumbnailCache({ maxEntries: 1 });
      const baseUri = "http://localhost:4400/";
      const url1 = "http://localhost:4400/api/file?path=%2Ftmp%2Ffirst.png";
      const url2 = "http://localhost:4400/api/file?path=%2Ftmp%2Fsecond.png";

      // Two concurrent callers share one fetch; aborting one must not cancel the other.
      const abortOne = new AbortController();
      const pA = cache.acquire(url1, {
        baseUri,
        scopeKey: "sess-1",
        targetMaxEdgePx: 480,
        signal: abortOne.signal,
      });
      const pB = cache.acquire(url1, {
        baseUri,
        scopeKey: "sess-1",
        targetMaxEdgePx: 480,
      });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

      abortOne.abort();
      await expect(pA).rejects.toMatchObject({ name: "AbortError" });

      deferred.resolve({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/png", etag: '"v1"' }),
        blob: async () => new Blob([buildMinimalPngHeader(false)], { type: "image/png" }),
      } as unknown as Response);

      const lease1 = await pB;
      expect(lease1.url).toBe("blob:ctrl-1");
      expect(lease1.etag).toBe('"v1"');

      // Acquiring url2 exceeds maxEntries=1 and evicts url1 from LRU, but url1 has an active lease
      // so it is marked pendingRevoke and MUST NOT be revoked yet.
      const lease2 = await cache.acquire(url2, {
        baseUri,
        scopeKey: "sess-1",
        targetMaxEdgePx: 480,
      });
      expect(lease2.url).toBe("blob:ctrl-2");
      expect(revoked).toEqual([]);
      expect(cache.stats().pendingRevokeCount).toBe(1);

      // Releasing lease1 finally revokes blob:ctrl-1.
      lease1.release();
      expect(revoked).toEqual(["blob:ctrl-1"]);

      // Relay v2 host switch clears old host entries, deferring revoke for active lease2 until released.
      (globalThis as { __CODEXHOST_RELAY_V2__?: unknown }).__CODEXHOST_RELAY_V2__ = {
        hostId: "host-b",
      };
      const lease3 = await cache.acquire(url2, {
        baseUri,
        scopeKey: "sess-1",
        targetMaxEdgePx: 480,
      });
      expect(lease3.url).toBe("blob:ctrl-3");
      expect(revoked).toEqual(["blob:ctrl-1"]);

      lease2.release();
      expect(revoked).toEqual(["blob:ctrl-1", "blob:ctrl-2"]);
      lease3.release();
      cache.clear();
      expect(revoked).toEqual(["blob:ctrl-1", "blob:ctrl-2", "blob:ctrl-3"]);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("evictUnleased() revokes only off-screen unleased entries and never touches active leases", async () => {
    let seq = 0;
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:unleased-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
    try {
      stubCanvasAndBitmap({ width: 1600, height: 1000 });
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/png" }),
        blob: async () => new Blob([buildMinimalPngHeader(false)], { type: "image/png" }),
      }));
      vi.stubGlobal("fetch", fetchMock);

      const cache = new ControlledImageThumbnailCache({ maxEntries: 8 });
      const baseUri = "http://localhost:4400/";
      const activeUrl = "http://localhost:4400/api/file?path=%2Ftmp%2Fvisible.png";
      const coldUrl = "http://localhost:4400/api/file?path=%2Ftmp%2Foffscreen.png";

      const activeLease = await cache.acquire(activeUrl, {
        baseUri,
        scopeKey: "sess-1",
        targetMaxEdgePx: 480,
      });
      const coldLease = await cache.acquire(coldUrl, {
        baseUri,
        scopeKey: "sess-1",
        targetMaxEdgePx: 480,
      });
      // Cold entry becomes unleased while activeLease stays mounted on screen.
      coldLease.release();
      expect(cache.stats().entries).toBe(2);

      const evicted = cache.evictUnleased();
      expect(evicted).toBe(1);
      expect(revoked).toEqual([coldLease.url]);
      expect(cache.stats().entries).toBe(1);
      expect(cache.stats().pendingRevokeCount).toBe(0);
      // Active lease remains cached and valid.
      const rePeek = cache.peekLease(activeUrl, {
        baseUri,
        scopeKey: "sess-1",
        targetMaxEdgePx: 480,
      });
      expect(rePeek?.url).toBe(activeLease.url);
      rePeek?.release();

      // Releasing activeLease later still leaves it cached until next evictUnleased().
      activeLease.release();
      expect(revoked).toEqual([coldLease.url]);
      expect(cache.evictUnleased()).toBe(1);
      expect(revoked).toEqual([coldLease.url, activeLease.url]);
      expect(cache.stats().entries).toBe(0);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("strictly allowlists controlled same-origin preview routes and rejects external URLs", () => {
    const base = "http://localhost:4400/app/";
    expect(
      isControlledSameOriginImageUrl("http://localhost:4400/api/file?path=%2Fa.png", base),
    ).toBe(true);
    expect(
      isControlledSameOriginImageUrl(
        "http://localhost:4400/app/api/remote-peer/file?sessionId=s&path=%2Fa.png",
        base,
      ),
    ).toBe(true);
    expect(isControlledSameOriginImageUrl("api/codexhost/groups/image?id=web-image:1", base)).toBe(
      true,
    );
    expect(
      isControlledSameOriginImageUrl("https://cdn.example.com/api/file?path=%2Fa.png", base),
    ).toBe(false);
    expect(isControlledSameOriginImageUrl("http://localhost:4400/other/pic.png", base)).toBe(false);
    expect(isControlledSameOriginImageUrl("blob:http://localhost:4400/123", base)).toBe(false);
    expect(isControlledSameOriginImageUrl("data:image/png;base64,AAAA", base)).toBe(false);
  });

  it("keeps external Markdown URLs on native <img> with zero fetch, while controlled same-origin images gate on viewport and keep Lightbox on original URL", async () => {
    const observer = installMockIntersectionObserver();
    let seq = 0;
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:md-thumb-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
    stubCanvasAndBitmap({ width: 2400, height: 1600 });

    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "image/png" }),
      blob: async () => new Blob([buildMinimalPngHeader(false)], { type: "image/png" }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    const origin = window.location.origin;
    const controlledUrl = `${origin}/api/file?path=%2Ftmp%2Fdiagram.png`;
    const externalUrl = "https://external.example.com/photo.png";
    const collectedGalleryEntries: LightboxGalleryEntry[] = [
      {
        key: `url:${controlledUrl}`,
        src: controlledUrl,
        alt: "local",
        fileName: "diagram.png",
      },
    ];

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          createElement(
            ImageLightboxGalleryProvider,
            {
              scopeKey: "sess-md",
              collectItems: () => collectedGalleryEntries,
              labels: {
                dialog: "Preview",
                close: "Close",
                previous: "Prev",
                next: "Next",
              },
            },
            createElement(
              MarkdownDelegateProvider,
              {
                fileImages: {
                  scopeKey: "sess-md",
                  resolve: (p: string) => (p === "/tmp/diagram.png" ? controlledUrl : undefined),
                  labels: previewLabels,
                },
              },
              createElement(MarkdownText, {
                text: `![ext](${externalUrl})\n\n![local](file:///tmp/diagram.png)`,
                labels: markdownLabels,
              }),
            ),
          ),
        );
      });

      // External URL renders directly on <img> with no-referrer and NEVER triggers fetch().
      const imgsBefore = Array.from(container.querySelectorAll("img"));
      expect(imgsBefore[0]?.getAttribute("src")).toBe(externalUrl);
      expect(imgsBefore[0]?.getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(imgsBefore[0]?.getAttribute("loading")).toBe("lazy");

      // Controlled image has NOT fetched yet because it hasn't entered viewport!
      expect(fetchMock).not.toHaveBeenCalled();
      expect(imgsBefore[1]?.getAttribute("src")).toBeNull();

      // Simulate controlled image entering the viewport.
      const localBtn = container.querySelectorAll("button")[1]!;
      await act(async () => {
        observer.emit([{ target: localBtn, isIntersecting: true }]);
      });

      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(container.querySelectorAll("img")[1]?.getAttribute("src")).toBe("blob:md-thumb-1");
      });
      expect(fetchMock).toHaveBeenCalledWith(
        controlledUrl,
        expect.objectContaining({ credentials: "same-origin" }),
      );

      // Fire load on inline thumbnail, then click to open Lightbox -> Lightbox MUST use original URL, NOT blob:md-thumb-1!
      const inlineLocalImg = container.querySelectorAll("img")[1]!;
      await act(async () => {
        inlineLocalImg.dispatchEvent(new Event("load"));
      });
      await act(async () => {
        localBtn.click();
      });

      const dialogImg = document.body.querySelector('[role="dialog"] img');
      expect(dialogImg?.getAttribute("src")).toBe(controlledUrl);
      expect(dialogImg?.getAttribute("src")).not.toBe("blob:md-thumb-1");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
