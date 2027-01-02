// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost:4400/" }
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BoundedImageDecodeQueue,
  ControlledImageThumbnailCache,
  IMAGE_PREVIEW_RESPONSE_HEADER,
  ImageLightboxGalleryProvider,
  MarkdownDelegateProvider,
  MarkdownText,
  PERSISTENT_THUMBNAIL_STORE_NAME,
  PersistentThumbnailStore,
  clearControlledImageThumbnailCache,
  clearImageThumbnailCachesForSignOut,
  clearInFlightControlledOriginalImages,
  computeThumbnailDimensions,
  computeThumbnailTargetMaxEdge,
  detectAnimatedImageHeader,
  downsampleImageBlob,
  isAnimatedImageHeader,
  isControlledSameOriginImageUrl,
  isMutableControlledImageUrl,
  isNoStoreCacheControl,
  quantizeTargetWidthSpec,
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

  const createdCanvases: MockOffscreenCanvas[] = [];

  class MockOffscreenCanvas {
    width: number;
    height: number;
    constructor(width: number, height: number) {
      this.width = width;
      this.height = height;
      createdCanvases.push(this);
    }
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
  return { createImageBitmapMock, drawn, createdCanvases };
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

function createFakeIdb() {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();
  let quotaFailures = 0;
  const makeRequest = <T>(exec: () => T): IDBRequest<T> => {
    const req = {
      result: undefined as unknown as T,
      error: null as DOMException | null,
      onsuccess: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
      onerror: null as ((this: IDBRequest<T>, ev: Event) => unknown) | null,
    } as unknown as IDBRequest<T>;
    queueMicrotask(() => {
      try {
        (req as { result: T }).result = exec();
        req.onsuccess?.call(req, new Event("success"));
      } catch (err) {
        (req as { error: DOMException | null }).error =
          err instanceof Error ? (err as unknown as DOMException) : new DOMException(String(err));
        req.onerror?.call(req, new Event("error"));
      }
    });
    return req;
  };
  const factory: IDBFactory = {
    open(name: string): IDBOpenDBRequest {
      let stores = databases.get(name);
      const isNew = stores === undefined;
      if (stores === undefined) {
        stores = new Map();
        databases.set(name, stores);
      }
      const dbStores = stores;
      const db = {
        name,
        version: 1,
        objectStoreNames: {
          contains: (s: string) => dbStores.has(s),
        } as DOMStringList,
        createObjectStore: (s: string) => {
          if (!dbStores.has(s)) dbStores.set(s, new Map());
          return {} as IDBObjectStore;
        },
        close: () => {},
        onversionchange: null,
        transaction(storeName: string): IDBTransaction {
          const map = dbStores.get(storeName)!;
          const before = new Map(map);
          const tx = {
            error: null as DOMException | null,
            oncomplete: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
            onerror: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
            onabort: null as ((this: IDBTransaction, ev: Event) => unknown) | null,
            objectStore: () =>
              ({
                get: (key: string) => makeRequest(() => map.get(key)),
                getAll: () => makeRequest(() => [...map.values()]),
                put: (value: { key: string }) => {
                  if (quotaFailures > 0) {
                    quotaFailures -= 1;
                    map.clear();
                    for (const [key, item] of before) map.set(key, item);
                    const error = new DOMException("Quota exceeded", "QuotaExceededError");
                    (tx as { error: DOMException | null }).error = error;
                    return makeRequest(() => {
                      throw error;
                    });
                  }

                  map.set(value.key, value);
                  return makeRequest(() => value.key);
                },
                delete: (key: string) => {
                  map.delete(key);
                  return makeRequest(() => undefined);
                },
                clear: () => {
                  map.clear();
                  return makeRequest(() => undefined);
                },
              }) as unknown as IDBObjectStore,
          } as unknown as IDBTransaction;
          queueMicrotask(() => {
            queueMicrotask(() => {
              if (tx.error) tx.onabort?.call(tx, new Event("abort"));
              else tx.oncomplete?.call(tx, new Event("complete"));
            });
          });
          return tx;
        },
      } as unknown as IDBDatabase;
      const openReq = {
        result: db,
        error: null,
        onupgradeneeded: null as
          ((this: IDBOpenDBRequest, ev: IDBVersionChangeEvent) => unknown) | null,
        onsuccess: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
        onerror: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
        onblocked: null as ((this: IDBOpenDBRequest, ev: Event) => unknown) | null,
      } as unknown as IDBOpenDBRequest;
      queueMicrotask(() => {
        if (isNew) {
          openReq.onupgradeneeded?.call(
            openReq,
            new Event("upgradeneeded") as IDBVersionChangeEvent,
          );
        }
        openReq.onsuccess?.call(openReq, new Event("success"));
      });
      return openReq;
    },
  } as unknown as IDBFactory;
  return {
    factory,
    failWrites(count: number) {
      quotaFailures = count;
    },
    keys(dbName: string): string[] {
      const map = databases.get(dbName)?.get(PERSISTENT_THUMBNAIL_STORE_NAME);
      return map ? [...map.keys()] : [];
    },
    dbNames(): string[] {
      return [...databases.keys()];
    },
  };
}

describe("BoundedImageDecodeQueue & browser-safe downsampling", () => {
  afterEach(() => {
    clearControlledImageThumbnailCache();
    clearInFlightControlledOriginalImages();
    sharedControlledImageThumbnailCache.configureLimits();
    resetControlledImageViewportObservers();
    delete (globalThis as { __CODEXHOST_RELAY_V2__?: unknown }).__CODEXHOST_RELAY_V2__;
    vi.useRealTimers();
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
    const budgetPromise = queue.acquireRawByteBudget(800).then((lease) => {
      budgetAcquired = true;
      return lease;
    });
    await Promise.resolve();
    expect(budgetAcquired).toBe(false);

    resolvers.shift()?.();
    resolvers.shift()?.();
    await Promise.all([p1, p3]);
    await vi.waitFor(() => expect(resolvers.length).toBe(1));
    resolvers.shift()?.();
    await expect(p2).resolves.toBe("ok");

    const budgetLease = await budgetPromise;
    expect(budgetAcquired).toBe(true);
    budgetLease.release();

    // Auto-detect mobile (coarse pointer / narrow viewport) caps decode at 1 and downloads at 2.
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({ matches: query.includes("pointer: coarse") })),
    );
    const mobileQueue = new BoundedImageDecodeQueue();
    expect(mobileQueue.stats().maxConcurrency).toBe(1);
    expect(mobileQueue.stats().maxConcurrentDownloads).toBe(2);
  });

  it("synchronously deducts raw-byte budget in drainBudgetWaiters so only fitting waiters wake, enforces download concurrency, and never leaks on abort", async () => {
    const queue = new BoundedImageDecodeQueue({
      maxConcurrency: 2,
      maxConcurrentDownloads: 2,
      maxQueuedRawBytes: 1_000,
    });

    const holder = await queue.acquireRawByteBudget(700);
    expect(queue.stats().reservedRawBytes).toBe(700);
    expect(queue.stats().activeDownloads).toBe(1);

    const woken: string[] = [];
    const w1 = queue.acquireRawByteBudget(600).then((lease) => {
      woken.push("w1");
      return lease;
    });
    const abortW2 = new AbortController();
    const w2 = queue.acquireRawByteBudget(600, abortW2.signal).then((lease) => {
      woken.push("w2");
      return lease;
    });
    const w3 = queue.acquireRawByteBudget(600).then((lease) => {
      woken.push("w3");
      return lease;
    });

    // Release holder (700 -> 0): ONLY w1 (600) fits in 1000-byte budget; w2 and w3 must stay queued.
    holder.release();
    expect(queue.stats().reservedRawBytes).toBe(600);
    expect(queue.stats().activeDownloads).toBe(1);

    const lease1 = await w1;
    await Promise.resolve();
    expect(woken).toEqual(["w1"]);

    // Abort w2 while waiting in queue -> does not leak or corrupt reservedRawBytes.
    abortW2.abort();
    await expect(w2).rejects.toMatchObject({ name: "AbortError" });
    expect(queue.stats().reservedRawBytes).toBe(600);
    expect(queue.stats().activeDownloads).toBe(1);

    // Adjusting lease1 downward from 600 -> 300 frees enough room (300 + 600 <= 1000) to wake w3 immediately!
    lease1.adjust(300);
    expect(queue.stats().reservedRawBytes).toBe(900);
    expect(queue.stats().activeDownloads).toBe(2);
    const lease3 = await w3;
    expect(woken).toEqual(["w1", "w3"]);

    // Even if bytes would fit (900 + 50 <= 1000), maxConcurrentDownloads=2 blocks a 3rd download!
    let w4Woken = false;
    const abortW4 = new AbortController();
    const w4 = queue.acquireRawByteBudget(50, abortW4.signal).then((lease) => {
      w4Woken = true;
      return lease;
    });
    await Promise.resolve();
    expect(w4Woken).toBe(false);

    // Release lease1 -> w4 is synchronously woken in drainBudgetWaiters, then aborted before microtask resumes.
    lease1.release();
    expect(queue.stats().reservedRawBytes).toBe(650);
    expect(queue.stats().activeDownloads).toBe(2);
    abortW4.abort();
    await expect(w4).rejects.toMatchObject({ name: "AbortError" });
    // Quota synchronously returned on post-wake abort!
    expect(queue.stats().reservedRawBytes).toBe(600);
    expect(queue.stats().activeDownloads).toBe(1);

    lease3.release();
    expect(queue.stats().reservedRawBytes).toBe(0);
    expect(queue.stats().activeDownloads).toBe(0);
  });

  it("wakes smaller queued budget waiters immediately when the head waiter aborts", async () => {
    const queue = new BoundedImageDecodeQueue({
      maxConcurrency: 2,
      maxConcurrentDownloads: 2,
      maxQueuedRawBytes: 1_000,
    });

    const holder = await queue.acquireRawByteBudget(600);
    const abortHead = new AbortController();
    const head = queue.acquireRawByteBudget(500, abortHead.signal);

    let smallerAcquired = false;
    const smaller = queue.acquireRawByteBudget(300).then((lease) => {
      smallerAcquired = true;
      return lease;
    });

    await Promise.resolve();
    expect(smallerAcquired).toBe(false);

    // Aborting the oversized head waiter unblocks the smaller waiter behind it without waiting on holder.
    abortHead.abort();
    await expect(head).rejects.toMatchObject({ name: "AbortError" });
    const smallerLease = await smaller;
    expect(smallerAcquired).toBe(true);
    expect(queue.stats().reservedRawBytes).toBe(900);
    expect(queue.stats().activeDownloads).toBe(2);

    smallerLease.release();
    holder.release();
    expect(queue.stats().reservedRawBytes).toBe(0);
    expect(queue.stats().activeDownloads).toBe(0);
  });

  it("skips animated GIF/APNG/WebP and SVG, preserves alpha PNG fallback, and always closes ImageBitmap on abort", async () => {
    expect(isAnimatedImageHeader(buildMinimalPngHeader(true), "image/png")).toBe(true);
    expect(isAnimatedImageHeader(buildMinimalPngHeader(false), "image/png")).toBe(false);
    expect(isAnimatedImageHeader(buildMinimalWebpHeader(true), "image/webp")).toBe(true);
    expect(isAnimatedImageHeader(buildMinimalWebpHeader(false), "image/webp")).toBe(false);

    let closes = 0;
    const { createImageBitmapMock, createdCanvases } = stubCanvasAndBitmap({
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
    expect(createdCanvases).toHaveLength(1);
    expect(createdCanvases[0]?.width).toBe(0);
    expect(createdCanvases[0]?.height).toBe(0);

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

  it("uses three-state APNG probing beyond 64 KiB metadata and never falls back to JPEG for alpha-capable media types", async () => {
    const buildPngWithMetadataBefore = (
      metadataBytes: number,
      trailingChunk: "acTL" | "IDAT",
    ): Uint8Array => {
      const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
      const ihdr = [
        0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0, 0, 0, 0,
      ];
      const metaHeader = [
        (metadataBytes >>> 24) & 0xff,
        (metadataBytes >>> 16) & 0xff,
        (metadataBytes >>> 8) & 0xff,
        metadataBytes & 0xff,
        0x74,
        0x45,
        0x58,
        0x74, // tEXt
      ];
      const metaCrc = [0, 0, 0, 0];
      const trailing =
        trailingChunk === "acTL"
          ? [0, 0, 0, 8, 0x61, 0x63, 0x54, 0x4c, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0]
          : [0, 0, 0, 0, 0x49, 0x44, 0x41, 0x54, 0, 0, 0, 0];
      const out = new Uint8Array(
        signature.length +
          ihdr.length +
          metaHeader.length +
          metadataBytes +
          metaCrc.length +
          trailing.length,
      );
      let cursor = 0;
      out.set(signature, cursor);
      cursor += signature.length;
      out.set(ihdr, cursor);
      cursor += ihdr.length;
      out.set(metaHeader, cursor);
      cursor += metaHeader.length;
      cursor += metadataBytes;
      out.set(metaCrc, cursor);
      cursor += metaCrc.length;
      out.set(trailing, cursor);
      return out;
    };

    // 80 KiB metadata pushes trailing chunk past the 64 KiB header window.
    const apngAfterLargeMeta = buildPngWithMetadataBefore(80 * 1024, "acTL");
    const staticAfterLargeMeta = buildPngWithMetadataBefore(80 * 1024, "IDAT");
    const hugeMetaBeyondProbeCap = buildPngWithMetadataBefore(600 * 1024, "IDAT");

    // Prefix scan returns "unknown" (never falsely "static") when metadata exceeds 64 KiB.
    expect(detectAnimatedImageHeader(apngAfterLargeMeta.subarray(0, 65_536), "image/png")).toBe(
      "unknown",
    );
    expect(detectAnimatedImageHeader(buildMinimalPngHeader(true), "image/png")).toBe("animated");
    expect(detectAnimatedImageHeader(buildMinimalPngHeader(false), "image/png")).toBe("static");

    const { createImageBitmapMock } = stubCanvasAndBitmap({ width: 2000, height: 1200 });

    // Bounded chunk stepping finds acTL at ~80 KiB and skips downsampling.
    const apngRes = await downsampleImageBlob(
      new Blob([apngAfterLargeMeta], { type: "image/png" }),
      { targetMaxEdgePx: 480, knownWidth: 2000, knownHeight: 1200 },
    );
    expect(apngRes.isOriginal).toBe(true);
    expect(createImageBitmapMock).not.toHaveBeenCalled();

    // Metadata exceeding 512 KiB probe ceiling stays "unknown" and conservatively preserves original.
    const hugeMetaRes = await downsampleImageBlob(
      new Blob([hugeMetaBeyondProbeCap], { type: "image/png" }),
      { targetMaxEdgePx: 480, knownWidth: 2000, knownHeight: 1200 },
    );
    expect(hugeMetaRes.isOriginal).toBe(true);
    expect(createImageBitmapMock).not.toHaveBeenCalled();

    // Bounded chunk stepping finds IDAT at ~80 KiB -> confirms static and downsamples.
    const staticRes = await downsampleImageBlob(
      new Blob([staticAfterLargeMeta], { type: "image/png" }),
      { targetMaxEdgePx: 480, knownWidth: 2000, knownHeight: 1200 },
    );
    expect(staticRes.isOriginal).toBe(false);
    expect(createImageBitmapMock).toHaveBeenCalledTimes(1);

    // Alpha-capable sources (PNG / WebP / AVIF) MUST preserve original Blob when WebP + PNG fail, NEVER outputting JPEG,
    // and still zero the OffscreenCanvas backing store in finally.
    const attemptedEncodings: string[] = [];
    const failedCanvases: AlphaFailCanvas[] = [];
    class AlphaFailCanvas {
      width: number;
      height: number;
      constructor(width: number, height: number) {
        this.width = width;
        this.height = height;
        failedCanvases.push(this);
      }
      getContext(kind: string) {
        return kind === "2d" ? { drawImage: vi.fn() } : null;
      }
      async convertToBlob(encodeOpts?: ImageEncodeOptions): Promise<Blob> {
        attemptedEncodings.push(encodeOpts?.type ?? "");
        if (encodeOpts?.type === "image/webp" || encodeOpts?.type === "image/png") {
          throw new Error(`${encodeOpts.type} encode failed`);
        }
        return new Blob([new Uint8Array(64)], { type: "image/jpeg" });
      }
    }
    vi.stubGlobal("OffscreenCanvas", AlphaFailCanvas);

    const alphaPng = new Blob([buildMinimalPngHeader(false)], { type: "image/png" });
    const alphaRes = await downsampleImageBlob(alphaPng, {
      targetMaxEdgePx: 480,
      knownWidth: 2000,
      knownHeight: 1200,
    });
    expect(alphaRes.isOriginal).toBe(true);
    expect(alphaRes.blob).toBe(alphaPng);
    expect(attemptedEncodings).toEqual(["image/webp", "image/png"]);
    expect(attemptedEncodings).not.toContain("image/jpeg");
    expect(failedCanvases).toHaveLength(1);
    expect(failedCanvases[0]?.width).toBe(0);
    expect(failedCanvases[0]?.height).toBe(0);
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

  it("revalidates mutable workspace paths with If-None-Match (304 reuse & 200 overwrite with pendingRevoke) while serving immutable routes directly from LRU", async () => {
    let seq = 0;
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:reval-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
    try {
      const { createImageBitmapMock } = stubCanvasAndBitmap({ width: 2000, height: 1200 });
      const baseUri = "http://localhost:4400/";
      const mutableUrl = "http://localhost:4400/api/file?path=%2Ftmp%2Fscreenshot.png";
      const immutableUrl = "http://localhost:4400/api/codexhost/groups/image?id=web-image:abc";

      expect(isMutableControlledImageUrl(mutableUrl, undefined, baseUri)).toBe(true);
      expect(isMutableControlledImageUrl(mutableUrl, "v1", baseUri)).toBe(false);
      expect(isMutableControlledImageUrl(immutableUrl, undefined, baseUri)).toBe(false);

      let serverVersion: "v1" | "v2" = "v1";
      const fetchMock = vi.fn(async (_input: string, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const inm = headers.get("if-none-match");
        const currentEtag = serverVersion === "v1" ? '"v1"' : '"v2"';
        if (inm === currentEtag) {
          return {
            ok: false,
            status: 304,
            headers: new Headers({ etag: currentEtag }),
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "image/png", etag: currentEtag }),
          blob: async () => new Blob([buildMinimalPngHeader(false)], { type: "image/png" }),
        } as unknown as Response;
      });
      vi.stubGlobal("fetch", fetchMock);

      const cache = new ControlledImageThumbnailCache({ maxEntries: 8 });

      // 1. Initial load fetches v1 and decodes once.
      const lease1 = await cache.acquire(mutableUrl, { baseUri, targetMaxEdgePx: 480 });
      expect(lease1.url).toBe("blob:reval-1");
      expect(lease1.etag).toBe('"v1"');
      expect(createImageBitmapMock).toHaveBeenCalledTimes(1);

      // 2. Subsequent acquire sends If-None-Match: "v1" -> 304 Not Modified reuses v1 without re-decoding.
      const lease2 = await cache.acquire(mutableUrl, { baseUri, targetMaxEdgePx: 480 });
      expect(lease2.url).toBe("blob:reval-1");
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
        cache: "no-cache",
        headers: { "If-None-Match": '"v1"' },
      });
      expect(createImageBitmapMock).toHaveBeenCalledTimes(1);

      // 3. File overwritten on disk -> server returns 200 + ETag "v2": new thumbnail created,
      //    old blob:reval-1 stays valid via pendingRevoke until lease1 & lease2 release!
      serverVersion = "v2";
      const lease3 = await cache.acquire(mutableUrl, { baseUri, targetMaxEdgePx: 480 });
      expect(lease3.url).toBe("blob:reval-2");
      expect(lease3.etag).toBe('"v2"');
      expect(createImageBitmapMock).toHaveBeenCalledTimes(2);
      expect(revoked).toEqual([]);

      lease1.release();
      expect(revoked).toEqual([]);
      lease2.release();
      expect(revoked).toEqual(["blob:reval-1"]);
      lease3.release();

      // 4. Immutable group attachment route hits LRU directly with zero extra fetch.
      const imm1 = await cache.acquire(immutableUrl, { baseUri, targetMaxEdgePx: 480 });
      const imm2 = await cache.acquire(immutableUrl, { baseUri, targetMaxEdgePx: 480 });
      expect(imm1.url).toBe(imm2.url);
      expect(fetchMock).toHaveBeenCalledTimes(4); // 3 for mutable + 1 for immutable
      imm1.release();
      imm2.release();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("starts a fresh request when a new acquire() arrives immediately after an immediate abort, and reuses the in-flight fetch within the 2s grace window", async () => {
    let seq = 0;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:retry-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn();
    try {
      stubCanvasAndBitmap({ width: 1600, height: 1000 });
      const deferred1 = Promise.withResolvers<Response>();
      const deferred2 = Promise.withResolvers<Response>();
      let callCount = 0;
      const fetchMock = vi.fn((_input: string, init?: RequestInit) => {
        callCount += 1;
        const current = callCount === 1 ? deferred1 : deferred2;
        init?.signal?.addEventListener(
          "abort",
          () => {
            const err = new Error("Aborted");
            err.name = "AbortError";
            current.reject(err);
          },
          { once: true },
        );
        return current.promise;
      });
      vi.stubGlobal("fetch", fetchMock);

      const cache = new ControlledImageThumbnailCache({ detachGraceMs: 0, persistentStore: null });
      const baseUri = "http://localhost:4400/";
      const url = "http://localhost:4400/api/file?path=%2Ftmp%2Frace.png";

      const ctrl1 = new AbortController();
      const firstPromise = cache.acquire(url, {
        baseUri,
        targetMaxEdgePx: 480,
        signal: ctrl1.signal,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // With detachGraceMs: 0, aborting the only subscriber cancels immediately so re-acquire starts a fresh request.
      ctrl1.abort();
      const secondPromise = cache.acquire(url, { baseUri, targetMaxEdgePx: 480 });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      await expect(firstPromise).rejects.toMatchObject({ name: "AbortError" });
      deferred2.resolve({
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "image/png", etag: '"fresh"' }),
        blob: async () => new Blob([buildMinimalPngHeader(false)], { type: "image/png" }),
      } as unknown as Response);

      const lease = await secondPromise;
      expect(lease.url).toBe("blob:retry-1");
      expect(lease.etag).toBe('"fresh"');
      lease.release();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("shows warm cached thumbnail immediately on mutable path remount while revalidating via If-None-Match and smoothly switching to updated v2", async () => {
    const observer = installMockIntersectionObserver();
    let seq = 0;
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:ui-reval-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
    stubCanvasAndBitmap({ width: 2000, height: 1200 });

    const origin = window.location.origin;
    const controlledUrl = `${origin}/api/file?path=%2Ftmp%2Flive-shot.png`;
    const revalDeferred = Promise.withResolvers<Response>();
    let fetchCount = 0;
    const fetchMock = vi.fn((_input: string, init?: RequestInit) => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "image/png", etag: '"v1"' }),
          blob: async () => new Blob([buildMinimalPngHeader(false)], { type: "image/png" }),
        } as unknown as Response);
      }
      expect(new Headers(init?.headers).get("if-none-match")).toBe('"v1"');
      return revalDeferred.promise;
    });
    vi.stubGlobal("fetch", fetchMock);

    const renderMarkdown = (root: ReturnType<typeof createRoot>) =>
      act(async () => {
        root.render(
          createElement(
            MarkdownDelegateProvider,
            {
              fileImages: {
                scopeKey: "sess-live-reval",
                resolve: (p: string) => (p === "/tmp/live-shot.png" ? controlledUrl : undefined),
                labels: previewLabels,
              },
            },
            createElement(MarkdownText, {
              text: "![live](file:///tmp/live-shot.png)",
              labels: markdownLabels,
            }),
          ),
        );
      });

    const container1 = document.createElement("div");
    const container2 = document.createElement("div");
    document.body.append(container1, container2);
    const root1 = createRoot(container1);
    const root2 = createRoot(container2);

    try {
      // First mount loads v1.
      await renderMarkdown(root1);
      await act(async () => {
        observer.emit([{ target: container1.querySelector("button")!, isIntersecting: true }]);
      });
      await vi.waitFor(() => {
        expect(container1.querySelector("img")?.getAttribute("src")).toBe("blob:ui-reval-1");
      });
      await act(async () => {
        root1.unmount();
      });

      // Second mount hits warm cache -> immediately displays blob:ui-reval-1 (no white flash)
      // while kicking off background If-None-Match revalidation.
      await renderMarkdown(root2);
      await act(async () => {
        observer.emit([{ target: container2.querySelector("button")!, isIntersecting: true }]);
      });
      expect(container2.querySelector("img")?.getAttribute("src")).toBe("blob:ui-reval-1");
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

      // File was overwritten -> 200 with ETag "v2" -> smoothly switches to blob:ui-reval-2 and revokes blob:ui-reval-1!
      await act(async () => {
        revalDeferred.resolve({
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "image/png", etag: '"v2"' }),
          blob: async () => new Blob([buildMinimalPngHeader(false)], { type: "image/png" }),
        } as unknown as Response);
        await revalDeferred.promise;
      });

      await vi.waitFor(() => {
        expect(container2.querySelector("img")?.getAttribute("src")).toBe("blob:ui-reval-2");
      });
      await vi.waitFor(() => {
        expect(revoked).toEqual(["blob:ui-reval-1"]);
      });
    } finally {
      await act(async () => {
        root2.unmount();
      });
      container1.remove();
      container2.remove();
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
      const firstFetchUrl = new URL(String(fetchMock.mock.calls[0]?.[0]));
      expect(firstFetchUrl.pathname).toBe("/api/file");
      expect(firstFetchUrl.searchParams.get("path")).toBe("/tmp/diagram.png");
      expect(firstFetchUrl.searchParams.get("imagePreview")).toBe("thumbnail");
      expect(Number(firstFetchUrl.searchParams.get("previewWidth"))).toBeGreaterThanOrEqual(320);
      expect(fetchMock.mock.calls[0]?.[1]).toEqual(
        expect.objectContaining({ credentials: "same-origin" }),
      );

      // The preview must not replace the original URL used for full-resolution viewing.
      const inlineLocalImg = container.querySelectorAll("img")[1]!;
      await act(async () => {
        inlineLocalImg.dispatchEvent(new Event("load"));
      });
      await act(async () => {
        localBtn.click();
      });

      await vi.waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(2);
        expect(document.body.querySelector('[role="dialog"] img')?.getAttribute("src")).toBe(
          "blob:md-thumb-2",
        );
      });
      // Lightbox fetches the unmodified original URL WITHOUT imagePreview=thumbnail.
      expect(String(fetchMock.mock.calls[1]?.[0])).toBe(controlledUrl);
      expect(document.querySelector('[role="dialog"] img[src="blob:md-thumb-1"]')).not.toBeNull();
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("uses server thumbnail directly when X-CodexHost-Image-Preview: thumbnail is returned and falls back to DPR-3 high-quality client downsampling for legacy hosts", async () => {
    let seq = 0;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:proto-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn();
    try {
      vi.stubGlobal("devicePixelRatio", 3);
      const { createImageBitmapMock, drawn } = stubCanvasAndBitmap({ width: 1170, height: 2532 });

      // DPR 3 target for 220 CSS px group thumbnail (maxLongEdgePx 768) => 660 -> quantized 704px.
      const targetAtDpr3 = computeThumbnailTargetMaxEdge(220, 768);
      expect(targetAtDpr3).toBe(660);
      const quantizedAtDpr3 = quantizeTargetWidthSpec(targetAtDpr3, 768);
      expect(quantizedAtDpr3).toBe(704);
      // Tall 1170x2532 screenshot at 704px keeps 325x704 (>= 305x660 DPR-3 screen pixels).
      expect(computeThumbnailDimensions(1170, 2532, quantizedAtDpr3)).toEqual({
        width: 325,
        height: 704,
      });

      const baseUri = "http://localhost:4400/";
      const modernUrl = "http://localhost:4400/api/codexhost/groups/image?id=web-image:modern";
      const legacyUrl = "http://localhost:4400/api/codexhost/groups/image?id=web-image:legacy";
      const fetchMock = vi.fn(async (input: string) => {
        const parsed = new URL(input);
        expect(parsed.searchParams.get("imagePreview")).toBe("thumbnail");
        expect(parsed.searchParams.get("previewWidth")).toBe("704");
        if (input.includes("modern")) {
          return {
            ok: true,
            status: 200,
            headers: new Headers({
              "content-type": "image/webp",
              etag: '"thumb-v1"',
              [IMAGE_PREVIEW_RESPONSE_HEADER]: "thumbnail",
            }),
            blob: async () => new Blob([new Uint8Array(256)], { type: "image/webp" }),
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({ "content-type": "image/png", etag: '"orig-v1"' }),
          blob: async () => new Blob([buildMinimalPngHeader(false)], { type: "image/png" }),
        } as unknown as Response;
      });
      vi.stubGlobal("fetch", fetchMock);

      const cache = new ControlledImageThumbnailCache({ persistentStore: null });

      // Modern host returns X-CodexHost-Image-Preview: thumbnail -> skips client canvas re-encoding and marks isOriginal: false.
      const modernLease = await cache.acquire(modernUrl, {
        baseUri,
        scopeKey: "room-1",
        targetMaxEdgePx: targetAtDpr3,
        maxLongEdgePx: 768,
        knownWidth: 1170,
        knownHeight: 2532,
      });
      expect(modernLease.isOriginal).toBe(false);
      expect(modernLease.naturalWidth).toBe(1170);
      expect(modernLease.naturalHeight).toBe(2532);
      expect(createImageBitmapMock).not.toHaveBeenCalled();
      modernLease.release();

      // Legacy host omits X-CodexHost-Image-Preview -> falls back to DPR-3 high-quality client downsampling (325x704).
      const legacyLease = await cache.acquire(legacyUrl, {
        baseUri,
        scopeKey: "room-1",
        targetMaxEdgePx: targetAtDpr3,
        maxLongEdgePx: 768,
        knownWidth: 1170,
        knownHeight: 2532,
      });
      expect(legacyLease.isOriginal).toBe(false);
      expect(createImageBitmapMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ resizeWidth: 325, resizeQuality: "high" }),
      );
      expect(drawn).toEqual([{ width: 325, height: 704 }]);
      legacyLease.release();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("retains in-flight inline preview download during the 2s grace window on brief scroll-out and aborts after timeout or when hidden", async () => {
    vi.useFakeTimers();
    let seq = 0;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:grace-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn();
    try {
      stubCanvasAndBitmap({ width: 1200, height: 800 });
      const signals: AbortSignal[] = [];
      const deferreds: Array<PromiseWithResolvers<Response>> = [];
      const fetchMock = vi.fn((_input: string, init?: RequestInit) => {
        const d = Promise.withResolvers<Response>();
        deferreds.push(d);
        if (init?.signal) {
          signals.push(init.signal);
          init.signal.addEventListener(
            "abort",
            () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              d.reject(err);
            },
            { once: true },
          );
        }
        return d.promise;
      });
      vi.stubGlobal("fetch", fetchMock);

      const cache = new ControlledImageThumbnailCache({
        detachGraceMs: 2_000,
        persistentStore: null,
      });
      const baseUri = "http://localhost:4400/";
      const url = "http://localhost:4400/api/codexhost/groups/image?id=web-image:grace1";

      // 1. Scroll out and return after 1s (< 2s grace) -> reuses the exact same fetch!
      const c1 = new AbortController();
      const p1 = cache.acquire(url, { baseUri, targetMaxEdgePx: 704, signal: c1.signal });
      expect(fetchMock).toHaveBeenCalledTimes(1);
      c1.abort();
      await expect(p1).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(signals[0]?.aborted).toBe(false);

      const c2 = new AbortController();
      const p2 = cache.acquire(url, { baseUri, targetMaxEdgePx: 704, signal: c2.signal });
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // 2. Scroll out again and wait full 2s grace -> fetch aborts to free bandwidth.
      c2.abort();
      await expect(p2).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(signals[0]?.aborted).toBe(true);

      // 3. New acquire starts fetch #2; abortIdleInFlight() (called on backgrounding) cancels immediately.
      const c3 = new AbortController();
      const p3 = cache.acquire(url, { baseUri, targetMaxEdgePx: 704, signal: c3.signal });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      c3.abort();
      await expect(p3).rejects.toMatchObject({ name: "AbortError" });
      expect(signals[1]?.aborted).toBe(false);
      expect(cache.abortIdleInFlight()).toBe(1);
      expect(signals[1]?.aborted).toBe(true);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("persists thumbnails in bounded IndexedDB across refresh, revalidates mutable ETags, enforces LRU/TTL/width buckets, and isolates Relay v2 hosts", async () => {
    let seq = 0;
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:idb-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn();

    try {
      const idb = createFakeIdb();
      let nowMs = 1_000_000;
      const makeStore = () =>
        new PersistentThumbnailStore({
          indexedDB: idb.factory,
          maxEntries: 2,
          maxBytes: 1_000,
          maxEntryBytes: 600,
          ttlMs: 10_000,
          now: () => nowMs,
        });

      const baseUri = "http://localhost:4400/";
      const immutableUrl = "http://localhost:4400/api/codexhost/groups/image?id=web-image:imm1";
      const mutableUrl = "http://localhost:4400/api/remote-peer/file?sessionId=s1&path=%2Fshot.png";
      let mutableEtag = '"v1"';
      const fetchMock = vi.fn(async (input: string, init?: RequestInit) => {
        const inm = new Headers(init?.headers).get("if-none-match");
        const etag = input.includes("shot.png") ? mutableEtag : '"imm-1"';
        if (inm === etag) {
          return {
            ok: false,
            status: 304,
            headers: new Headers({ etag }),
          } as unknown as Response;
        }
        return {
          ok: true,
          status: 200,
          headers: new Headers({
            "content-type": "image/webp",
            etag,
            [IMAGE_PREVIEW_RESPONSE_HEADER]: "thumbnail",
          }),
          blob: async () => new Blob([new Uint8Array(300)], { type: "image/webp" }),
        } as unknown as Response;
      });
      vi.stubGlobal("fetch", fetchMock);

      // Session 1: fetch immutable + mutable at DPR-3 width 704px and persist.
      const store1 = makeStore();
      const cache1 = new ControlledImageThumbnailCache({ persistentStore: store1 });
      const l1 = await cache1.acquire(immutableUrl, {
        baseUri,
        targetMaxEdgePx: 660,
        maxLongEdgePx: 768,
      });
      const l2 = await cache1.acquire(mutableUrl, {
        baseUri,
        targetMaxEdgePx: 660,
        maxLongEdgePx: 768,
      });
      await cache1.flushPersistence();
      expect(fetchMock).toHaveBeenCalledTimes(2);
      l1.release();
      l2.release();
      cache1.clear();
      store1.close();

      // Simulate page refresh: brand-new cache + store backed by same IndexedDB!
      const store2 = makeStore();
      const cache2 = new ControlledImageThumbnailCache({ persistentStore: store2 });
      // 1. Immutable group image is never painted before server confirmation; IF-NONE-MATCH -> 304
      //    reuses the persisted bytes with a 0-byte body while proving current access.
      const l1AfterRefresh = await cache2.acquire(immutableUrl, {
        baseUri,
        targetMaxEdgePx: 660,
        maxLongEdgePx: 768,
      });
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get("if-none-match")).toBe(
        '"imm-1"',
      );
      l1AfterRefresh.release();

      // 2. Mutable peer image likewise confirms current authorization via 304 (0 body bytes).
      const l2AfterRefresh = await cache2.acquire(mutableUrl, {
        baseUri,
        targetMaxEdgePx: 660,
        maxLongEdgePx: 768,
      });
      expect(fetchMock).toHaveBeenCalledTimes(4);
      expect(new Headers(fetchMock.mock.calls[3]?.[1]?.headers).get("if-none-match")).toBe('"v1"');
      l2AfterRefresh.release();

      // 3. Different width bucket (256px vs 704px) never collides; TTL expiry refetches cleanly.
      nowMs += 20_000; // Past 10s TTL!
      cache2.clear();
      const l1Expired = await cache2.acquire(immutableUrl, {
        baseUri,
        targetMaxEdgePx: 660,
        maxLongEdgePx: 768,
      });
      expect(fetchMock).toHaveBeenCalledTimes(5);
      await cache2.flushPersistence();
      l1Expired.release();

      // 4. Bounded LRU capacity (maxEntries: 2): adding 2 more entries evicts oldest entry.
      const extraA = "http://localhost:4400/api/codexhost/groups/image?id=web-image:extraA";
      const extraB = "http://localhost:4400/api/codexhost/groups/image?id=web-image:extraB";
      (
        await cache2.acquire(extraA, { baseUri, targetMaxEdgePx: 660, maxLongEdgePx: 768 })
      ).release();
      (
        await cache2.acquire(extraB, { baseUri, targetMaxEdgePx: 660, maxLongEdgePx: 768 })
      ).release();
      await cache2.flushPersistence();
      expect(store2.stats().entries).toBeLessThanOrEqual(2);
      expect(store2.stats().totalBytes).toBeLessThanOrEqual(1_000);

      // 5. Relay v2 host switch opens an isolated DB name so hosts never collide.
      (globalThis as { __CODEXHOST_RELAY_V2__?: unknown }).__CODEXHOST_RELAY_V2__ = {
        hostId: "peer-host-b",
      };
      (
        await cache2.acquire(immutableUrl, { baseUri, targetMaxEdgePx: 660, maxLongEdgePx: 768 })
      ).release();
      await cache2.flushPersistence();
      expect(idb.dbNames().some((name) => name.includes("peer-host-b"))).toBe(true);
      cache2.clear();
      store2.close();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  function createMemoryPersistentStore() {
    const records = new Map<
      string,
      {
        readonly key: string;
        readonly blob: Blob;
        readonly bytes: number;
        readonly etag: string | undefined;
        readonly targetWidthSpec: number;
      }
    >();
    const store = {
      isAvailable: true,
      get: vi.fn(async (key: string, expectedWidth?: number) => {
        const record = records.get(key);
        return record !== undefined &&
          (expectedWidth === undefined || record.targetWidthSpec === expectedWidth)
          ? record
          : undefined;
      }),
      put: vi.fn(
        async (input: {
          readonly key: string;
          readonly blob: Blob;
          readonly bytes: number;
          readonly etag: string | undefined;
          readonly targetWidthSpec: number;
        }) => {
          records.set(input.key, { ...input });
          return true;
        },
      ),
      delete: vi.fn(async (key: string) => {
        records.delete(key);
      }),
      touch: vi.fn(async () => undefined),
      clear: vi.fn(async () => {
        records.clear();
      }),
      stats: vi.fn(() => ({ entries: records.size, totalBytes: 0, available: true })),
      close: vi.fn(),
    };
    return { store: store as unknown as PersistentThumbnailStore, records };
  }

  it("retains the persisted LRU after quota rollback and never rewrites a cleared record", async () => {
    const idb = createFakeIdb();
    let now = 100;
    const dbName = "thumbnail-rollback";
    const store = new PersistentThumbnailStore({
      indexedDB: idb.factory,
      dbName,
      maxEntries: 2,
      now: () => now,
    });
    const record = (key: string) => ({
      key,
      blob: new Blob(["preview"], { type: "image/png" }),
      bytes: 7,
      mediaType: "image/png",
      isOriginal: false,
      serverThumbnail: true,
      naturalWidth: undefined,
      naturalHeight: undefined,
      decodedWidth: undefined,
      decodedHeight: undefined,
      etag: '"v1"',
      targetWidthSpec: 384,
    });
    expect(await store.put(record("a"))).toBe(true);
    expect(await store.put(record("b"))).toBe(true);
    idb.failWrites(2);
    expect(await store.put(record("c"))).toBe(false);
    expect(idb.keys(dbName)).toEqual(["a", "b"]);
    expect(store.stats()).toMatchObject({ entries: 2, totalBytes: 14 });
    expect(await store.put(record("d"))).toBe(true);
    expect(idb.keys(dbName)).toEqual(["b", "d"]);
    expect(store.stats()).toMatchObject({ entries: 2, totalBytes: 14 });

    now += 120_000;
    await Promise.all([store.get("b"), store.touch("d"), store.clear()]);
    expect(idb.keys(dbName)).toEqual([]);
    expect(store.stats()).toMatchObject({ entries: 0, totalBytes: 0 });
    await store.touch("d");
    expect(idb.keys(dbName)).toEqual([]);
    store.close();
  });

  it("revokes no-store URLs whose final subscriber leaves during the grace interval", async () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:grace-no-store");
    const pending = Promise.withResolvers<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => pending.promise),
    );
    const cache = new ControlledImageThumbnailCache({ persistentStore: null, detachGraceMs: 2000 });
    const signal = new AbortController();
    const acquire = cache.acquire("http://localhost:4400/api/file?path=%2Ftmp%2Fgrace.png", {
      signal: signal.signal,
    });
    const rejected = expect(acquire).rejects.toMatchObject({ name: "AbortError" });
    signal.abort();
    await rejected;
    pending.resolve(
      new Response(new Blob(["preview"]), {
        headers: { "Cache-Control": "no-store", [IMAGE_PREVIEW_RESPONSE_HEADER]: "thumbnail" },
      }),
    );
    await vi.waitFor(() => expect(revoke).toHaveBeenCalledExactlyOnceWith("blob:grace-no-store"));
    expect(cache.stats()).toMatchObject({ entries: 0, inFlightCount: 0 });
  });

  it("reloads a failed thumbnail with fresh bytes, and evicts stale entries on a 200 no-store", async () => {
    let seq = 0;
    const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => "blob:reload-" + String(++seq));
    const { store, records } = createMemoryPersistentStore();
    const cache = new ControlledImageThumbnailCache({ persistentStore: store });
    const url = "http://localhost:4400/api/codexhost/groups/image?id=web-image:corrupt";
    const request = (noStore: boolean) =>
      new Response(new Blob(["preview"]), {
        headers: {
          "Cache-Control": noStore ? "no-store" : "private, max-age=60",
          ETag: '"v1"',
          [IMAGE_PREVIEW_RESPONSE_HEADER]: "thumbnail",
        },
      });
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();
    fetchMock.mockResolvedValueOnce(request(false)).mockResolvedValueOnce(request(true));
    vi.stubGlobal("fetch", fetchMock);
    const previous = await cache.acquire(url);
    await cache.flushPersistence();
    expect(records.size).toBe(1);

    const recovered = await cache.acquire(url, { reload: true });
    expect(fetchMock.mock.calls[1]?.[1].cache).toBe("reload");
    expect(new Headers(fetchMock.mock.calls[1]?.[1].headers).get("If-None-Match")).toBeNull();
    expect(cache.peekLease(url)).toBeUndefined();
    await cache.flushPersistence();
    expect(records.size).toBe(0);
    expect(revoke).not.toHaveBeenCalled();
    previous.release();
    recovered.release();
    expect(revoke.mock.calls).toEqual([["blob:reload-1"], ["blob:reload-2"]]);
  });

  it("respects Cache-Control: no-store and never paints persisted bytes before server confirmation", async () => {
    expect(isNoStoreCacheControl("private, no-store")).toBe(true);
    expect(isNoStoreCacheControl("NO-STORE, max-age=0")).toBe(true);
    expect(isNoStoreCacheControl("private, no-cache")).toBe(false);
    expect(isNoStoreCacheControl("public, max-age=300")).toBe(false);
    expect(isNoStoreCacheControl(null)).toBe(false);
    expect(isNoStoreCacheControl(undefined)).toBe(false);

    let seq = 0;
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:security-${String(++seq)}`);
    const { store, records } = createMemoryPersistentStore();
    const cache = new ControlledImageThumbnailCache({ persistentStore: store });
    const baseUri = "http://localhost:4400/";
    const url = `${baseUri}api/codexhost/groups/image?id=web-image:secret`;
    const options = { baseUri, targetMaxEdgePx: 660, maxLongEdgePx: 768 };
    let cacheControl = "private, no-store";
    let status = 200;
    let deferred: PromiseWithResolvers<Response> | undefined;
    const fetchMock = vi.fn(async () => {
      if (deferred !== undefined) return deferred.promise;
      if (status === 304) {
        return {
          ok: false,
          status: 304,
          headers: new Headers({ "cache-control": cacheControl, etag: '"s1"' }),
        } as unknown as Response;
      }
      return {
        ok: true,
        status,
        headers: new Headers({
          "cache-control": cacheControl,
          etag: '"s1"',
          "content-type": "image/webp",
          [IMAGE_PREVIEW_RESPONSE_HEADER]: "thumbnail",
        }),
        blob: async () => new Blob([new Uint8Array(300)], { type: "image/webp" }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      // 200 with no-store: display in memory, never persist.
      const first = await cache.acquire(url, options);
      await cache.flushPersistence();
      expect(records.size).toBe(0);
      expect(store.put).not.toHaveBeenCalled();
      first.release();
      cache.clear();

      // Storable 200: persists with validator.
      cacheControl = "private, max-age=60";
      const second = await cache.acquire(url, options);
      await cache.flushPersistence();
      expect(records.size).toBe(1);
      second.release();
      cache.clear();

      // In-flight 304 confirmation: persisted bytes are NOT painted before the server validates access.
      deferred = Promise.withResolvers<Response>();
      const pendingAcquire = cache.acquire(url, options);
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
      expect(new Headers(fetchMock.mock.calls[2]?.[1]?.headers).get("if-none-match")).toBe('"s1"');
      expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
      deferred.resolve({
        ok: false,
        status: 304,
        headers: new Headers({ "cache-control": "private, max-age=60", etag: '"s1"' }),
      } as unknown as Response);
      deferred = undefined;
      const confirmed = await pendingAcquire;
      expect(URL.createObjectURL).toHaveBeenCalledTimes(3);
      confirmed.release();
      cache.clear();

      // 304 with no-store: confirms current access but drops persisted bytes.
      cacheControl = "private, no-store";
      status = 304;
      const noStoreConfirmed = await cache.acquire(url, options);
      await cache.flushPersistence();
      expect(records.size).toBe(0);
      noStoreConfirmed.release();
      cache.clear();

      // Without persisted bytes, the next acquire must fetch a fresh 200 body.
      status = 200;
      cacheControl = "private, max-age=60";
      const refreshed = await cache.acquire(url, options);
      expect(fetchMock).toHaveBeenCalledTimes(5);
      expect(new Headers(fetchMock.mock.calls[4]?.[1]?.headers).get("if-none-match")).toBeNull();
      refreshed.release();
      await cache.flushPersistence();
      expect(records.size).toBe(1);
    } finally {
      URL.createObjectURL = origCreate;
    }
  });

  it("purges persisted and in-memory records on 401/403/404/410 and clears caches on sign-out", async () => {
    const origCreate = URL.createObjectURL;
    URL.createObjectURL = vi.fn(() => "blob:security-purge");
    const { store, records } = createMemoryPersistentStore();
    const cache = new ControlledImageThumbnailCache({ persistentStore: store });
    const baseUri = "http://localhost:4400/";
    const options = { baseUri, targetMaxEdgePx: 660, maxLongEdgePx: 768 };
    let status = 200;
    const fetchMock = vi.fn(async () => {
      if (status !== 200) return { ok: false, status } as unknown as Response;
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          "content-type": "image/webp",
          etag: '"ok-1"',
          [IMAGE_PREVIEW_RESPONSE_HEADER]: "thumbnail",
        }),
        blob: async () => new Blob([new Uint8Array(300)], { type: "image/webp" }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      for (const rejection of [401, 403, 404, 410]) {
        status = 200;
        const url = `${baseUri}api/codexhost/groups/image?id=web-image:denied-${String(rejection)}`;
        const granted = await cache.acquire(url, options);
        await cache.flushPersistence();
        expect(records.size).toBe(1);
        granted.release();
        cache.clear();

        status = rejection;
        await expect(cache.acquire(url, options)).rejects.toThrow(`HTTP ${String(rejection)}`);
        await cache.flushPersistence();
        expect(records.size).toBe(0);
        expect(cache.stats().entries).toBe(0);
      }

      // A live in-memory record is also retired when revalidation is denied mid-session.
      status = 200;
      const mutableUrl = `${baseUri}api/remote-peer/file?sessionId=s1&path=%2Fdenied.png`;
      const live = await cache.acquire(mutableUrl, options);
      expect(cache.stats().entries).toBe(1);
      live.release();
      status = 403;
      await expect(cache.acquire(mutableUrl, options)).rejects.toThrow("HTTP 403");
      expect(cache.stats().entries).toBe(0);

      // Sign-out clears both the shared in-memory cache and this host-scoped persistent store.
      status = 200;
      const forSignOut = await cache.acquire(
        `${baseUri}api/codexhost/groups/image?id=web-image:logout`,
        options,
      );
      await cache.flushPersistence();
      expect(records.size).toBe(1);
      forSignOut.release();
      await clearImageThumbnailCachesForSignOut(store);
      expect(store.clear).toHaveBeenCalledTimes(1);
      expect(records.size).toBe(0);
      expect(sharedControlledImageThumbnailCache.stats().entries).toBe(0);
    } finally {
      URL.createObjectURL = origCreate;
    }
  });

  it("keeps no-store thumbnails active-consumer-only across shared consumers, 304, and revocation", async () => {
    let seq = 0;
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn(() => `blob:nostore-shared-${String(++seq)}`);
    URL.revokeObjectURL = vi.fn((url: string) => {
      revoked.push(url);
    });
    const { store, records } = createMemoryPersistentStore();
    const cache = new ControlledImageThumbnailCache({ persistentStore: store });
    const baseUri = "http://localhost:4400/";
    const url = `${baseUri}api/remote-peer/file?sessionId=s1&path=%2Fn-protected.png`;
    const options = { baseUri, targetMaxEdgePx: 660, maxLongEdgePx: 768 };
    let status = 200;
    let cacheControl = "private, no-store";
    const fetchMock = vi.fn(async () => {
      if (status !== 200) return { ok: false, status } as unknown as Response;
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          "cache-control": cacheControl,
          etag: '"ns-1"',
          "content-type": "image/webp",
          [IMAGE_PREVIEW_RESPONSE_HEADER]: "thumbnail",
        }),
        blob: async () => new Blob([new Uint8Array(300)], { type: "image/webp" }),
      } as unknown as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    try {
      // Two simultaneous consumers share one fetch, but no reusable LRU/IDB entry is created.
      const [a, b] = await Promise.all([cache.acquire(url, options), cache.acquire(url, options)]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(a.url).toBe(b.url);
      expect(cache.stats().entries).toBe(0);
      expect(cache.peekLease(url, options)).toBeUndefined();
      expect(records.size).toBe(0);
      expect(revoked).toEqual([]);

      a.release();
      expect(revoked).toEqual([]);
      b.release();
      expect(revoked).toEqual(["blob:nostore-shared-1"]);

      // A cacheable 200 enters LRU + IDB; a following 304 with no-store must drop both.
      cacheControl = "private, max-age=60";
      const cacheable = await cache.acquire(url, options);
      await cache.flushPersistence();
      expect(cache.stats().entries).toBe(1);
      expect(records.size).toBe(1);
      cacheable.release();

      cacheControl = "private, no-store";
      status = 304;
      fetchMock.mockImplementationOnce(
        async () =>
          ({
            ok: false,
            status: 304,
            headers: new Headers({ "cache-control": "private, no-store", etag: '"ns-1"' }),
          }) as unknown as Response,
      );
      const confirmed = await cache.acquire(url, options);
      await cache.flushPersistence();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(cache.stats().entries).toBe(0);
      expect(records.size).toBe(0);
      confirmed.release();
      expect(revoked).toEqual(["blob:nostore-shared-1", "blob:nostore-shared-2"]);

      // After access is revoked, re-acquiring hits the server and never paints the old blob.
      status = 403;
      await expect(cache.acquire(url, options)).rejects.toThrow("HTTP 403");
      expect(URL.createObjectURL).toHaveBeenCalledTimes(2);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });
});
