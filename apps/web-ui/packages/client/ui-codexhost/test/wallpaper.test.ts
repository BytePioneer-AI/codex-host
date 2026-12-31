// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_WALLPAPER_BYTES,
  WALLPAPER_ACTIVE_ATTRIBUTE,
  WALLPAPER_FILE_ACCEPT,
  WallpaperController,
} from "../src/client/wallpaper.ts";

interface FakeStoredRecord {
  blob: Blob;
  name: string;
  opacity: number;
  updatedAt: number;
}

function createFakeIndexedDb() {
  const stores = new Map<string, Map<string, unknown>>();

  function getStore(dbName: string): Map<string, unknown> {
    let store = stores.get(dbName);
    if (!store) {
      store = new Map<string, unknown>();
      stores.set(dbName, store);
    }
    return store;
  }

  const fakeIdb = {
    open(dbName: string) {
      const request: Record<string, unknown> = {};
      const storeMap = getStore(dbName);
      const db = {
        objectStoreNames: {
          contains: () => true,
        },
        createObjectStore: () => ({}),
        transaction: (_storeName: string, _mode: string) => {
          const tx: Record<string, unknown> = {};
          const finish = () => {
            queueMicrotask(() => {
              const oncomplete = tx.oncomplete as (() => void) | undefined;
              oncomplete?.();
            });
          };
          tx.objectStore = () => ({
            get(key: string) {
              const req: Record<string, unknown> = {};
              queueMicrotask(() => {
                req.result = storeMap.get(key);
                const onsuccess = req.onsuccess as (() => void) | undefined;
                onsuccess?.();
              });
              return req;
            },
            put(value: unknown, key: string) {
              storeMap.set(key, value);
              finish();
              return {};
            },
            delete(key: string) {
              storeMap.delete(key);
              finish();
              return {};
            },
          });
          return tx;
        },
        close: () => {},
      };

      queueMicrotask(() => {
        request.result = db;
        const onupgradeneeded = request.onupgradeneeded as (() => void) | undefined;
        onupgradeneeded?.();
        const onsuccess = request.onsuccess as (() => void) | undefined;
        onsuccess?.();
      });
      return request;
    },
  };

  return {
    fakeIdb,
    readCurrent(dbName = "codexhost.web.wallpaper.v1"): FakeStoredRecord | undefined {
      return stores.get(dbName)?.get("current") as FakeStoredRecord | undefined;
    },
  };
}

describe("WallpaperController upload validation", () => {
  let idbHarness: ReturnType<typeof createFakeIndexedDb>;
  let controller: WallpaperController | null = null;
  let objectUrlSeq = 0;

  beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = "";
    document.body.removeAttribute(WALLPAPER_ACTIVE_ATTRIBUTE);
    idbHarness = createFakeIndexedDb();
    objectUrlSeq = 0;

    vi.stubGlobal("indexedDB", idbHarness.fakeIdb);
    vi.stubGlobal("URL", {
      createObjectURL: () => `blob:wallpaper-${++objectUrlSeq}`,
      revokeObjectURL: () => {},
    });
  });

  afterEach(() => {
    controller?.dispose();
    controller = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("includes HEIC/HEIF MIME types and extensions in the file input accept filter", () => {
    expect(WALLPAPER_FILE_ACCEPT).toContain("image/heic");
    expect(WALLPAPER_FILE_ACCEPT).toContain("image/heif");
    expect(WALLPAPER_FILE_ACCEPT).toContain(".heic");
    expect(WALLPAPER_FILE_ACCEPT).toContain(".heif");
  });

  it.each<{
    label: string;
    name: string;
    type: string;
    expectedBlobType: string;
  }>([
    {
      label: "HEIC with image/heic MIME",
      name: "IMG_1001.HEIC",
      type: "image/heic",
      expectedBlobType: "image/heic",
    },
    {
      label: "HEIF with image/heif MIME",
      name: "photo.heif",
      type: "image/heif",
      expectedBlobType: "image/heif",
    },
    {
      label: "iOS Files HEIC with empty MIME",
      name: "IMG_2002.HEIC",
      type: "",
      expectedBlobType: "image/heic",
    },
    {
      label: "iOS Files JPEG with empty MIME",
      name: "background.jpg",
      type: "",
      expectedBlobType: "image/jpeg",
    },
    {
      label: "extensionless image with empty MIME",
      name: "IMG_3003",
      type: "",
      expectedBlobType: "",
    },
    {
      label: "octet-stream HEIC file",
      name: "photo.heic",
      type: "application/octet-stream",
      expectedBlobType: "image/heic",
    },
  ])("accepts decodable $label", async ({ name, type, expectedBlobType }) => {
    vi.stubGlobal("createImageBitmap", async () => ({
      width: 1170,
      height: 2532,
      close: () => {},
    }));

    controller = new WallpaperController();
    const file = new File([new Uint8Array([1, 2, 3, 4])], name, { type });

    const ok = await controller.upload(file);

    expect(ok).toBe(true);
    expect(controller.getSnapshot()).toMatchObject({
      hasImage: true,
      name,
      loading: false,
      error: null,
    });
    expect(document.body.hasAttribute(WALLPAPER_ACTIVE_ATTRIBUTE)).toBe(true);
    expect(idbHarness.readCurrent()?.blob.type).toBe(expectedBlobType);
  });

  it.each<{
    label: string;
    name: string;
    type: string;
  }>([
    { label: "empty MIME with non-image .txt extension", name: "notes.txt", type: "" },
    { label: "empty MIME with .svg extension", name: "icon.svg", type: "" },
    { label: "explicit SVG MIME", name: "icon.svg", type: "image/svg+xml" },
    { label: "explicit text/plain disguised with .png name", name: "fake.png", type: "text/plain" },
    {
      label: "octet-stream with non-image extension",
      name: "archive.bin",
      type: "application/octet-stream",
    },
  ])("rejects $label with invalid-format before decoding", async ({ name, type }) => {
    const decodeSpy = vi.fn(async () => ({ width: 100, height: 100, close: () => {} }));
    vi.stubGlobal("createImageBitmap", decodeSpy);

    controller = new WallpaperController();
    const file = new File(["not an image"], name, { type });

    const ok = await controller.upload(file);

    expect(ok).toBe(false);
    expect(controller.getSnapshot().error).toBe("invalid-format");
    expect(controller.getSnapshot().hasImage).toBe(false);
    expect(decodeSpy).not.toHaveBeenCalled();
  });

  it.each<{
    label: string;
    name: string;
    type: string;
  }>([
    { label: "corrupt HEIC file", name: "corrupt.heic", type: "image/heic" },
    { label: "corrupt empty-MIME JPG file", name: "fake.jpg", type: "" },
    { label: "corrupt extensionless file with empty MIME", name: "blobdata", type: "" },
  ])("rejects undecodable $label with decode-failed", async ({ name, type }) => {
    vi.stubGlobal("createImageBitmap", async () => {
      throw new Error("Invalid image data");
    });

    controller = new WallpaperController();
    const file = new File(["forged-bytes"], name, { type });

    const ok = await controller.upload(file);

    expect(ok).toBe(false);
    expect(controller.getSnapshot().error).toBe("decode-failed");
    expect(controller.getSnapshot().hasImage).toBe(false);
  });

  it("enforces the maximum wallpaper file size even for HEIC and empty-MIME files", async () => {
    vi.stubGlobal("createImageBitmap", async () => ({ width: 100, height: 100, close: () => {} }));

    controller = new WallpaperController();
    const oversized = new File([new Uint8Array([1])], "huge.heic", { type: "" });
    Object.defineProperty(oversized, "size", { value: MAX_WALLPAPER_BYTES + 1 });

    const ok = await controller.upload(oversized);

    expect(ok).toBe(false);
    expect(controller.getSnapshot().error).toBe("file-too-large");
  });
});
