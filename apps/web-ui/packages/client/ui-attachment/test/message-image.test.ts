// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AttachmentId, ImageAttachmentRef } from "@deepseek-ai/dsh-attachment";
import {
  MessageImage,
  type ImageLoader,
  type MessageImageLabels,
  type OriginalImageLease,
} from "../src/MessageImage.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LABELS: MessageImageLabels = {
  image: "Image",
  open: "Open original",
  openNamed: (name) => `Open ${name}`,
  loading: "Loading",
  loadFailed: "Retry",
  tooLarge: "Too large",
  lightbox: {
    dialog: "Image preview",
    close: "Close preview",
  },
};

function makeAttachment(
  id: string,
  overrides: Partial<Omit<ImageAttachmentRef, "attachmentId">> = {},
): ImageAttachmentRef {
  return {
    attachmentId: id as AttachmentId,
    mediaType: "image/png",
    bytes: 4096,
    width: 1920,
    height: 1080,
    ...overrides,
  };
}

describe("MessageImage thumbnail aspect-ratio and on-demand lightbox originals", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("locks aspect-ratio to recorded original dimensions, loads full original only when ImageLightbox opens, and releases on close", async () => {
    // Metadata lacks width/height (0x0), while cache recorded original 1920x1080 alongside a 480x270 thumbnail.
    const attachment = makeAttachment("att-hd", { width: 0, height: 0 });
    const releaseOriginal = vi.fn();
    let resolveOriginalPromise!: (lease: OriginalImageLease) => void;
    const loadOriginal = vi.fn(
      () =>
        new Promise<OriginalImageLease>((resolve) => {
          resolveOriginalPromise = resolve;
        }),
    );
    const loader: ImageLoader = Object.assign(
      vi.fn(async () => "blob:thumb-480x270"),
      {
        peek: () => "blob:thumb-480x270",
        dimensions: () => ({ width: 1920, height: 1080 }),
        loadOriginal,
      },
    );

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          createElement(MessageImage, {
            image: { attachment },
            load: loader,
            variant: "single",
            labels: LABELS,
          }),
        );
      });

      const frame = host.querySelector<HTMLButtonElement>("button")!;
      const thumbImg = frame.querySelector<HTMLImageElement>("img")!;
      expect(thumbImg.getAttribute("src")).toBe("blob:thumb-480x270");
      expect(frame.style.width).toBe("240px");
      expect(frame.style.height).toBe("135px");
      expect(frame.style.aspectRatio).toBe("240 / 135");
      expect(loadOriginal).not.toHaveBeenCalled();

      // Firing onLoad with downsampled thumbnail dimensions must not cause layout shift.
      Object.defineProperty(thumbImg, "naturalWidth", { configurable: true, value: 480 });
      Object.defineProperty(thumbImg, "naturalHeight", { configurable: true, value: 270 });
      await act(async () => {
        thumbImg.dispatchEvent(new Event("load"));
      });
      expect(frame.style.width).toBe("240px");
      expect(frame.style.height).toBe("135px");

      // Opening ImageLightbox triggers loadOriginal on demand; thumbnail shows immediately until original resolves.
      await act(async () => {
        frame.click();
      });
      expect(loadOriginal).toHaveBeenCalledTimes(1);
      const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]')!;
      expect(dialog).not.toBeNull();
      expect(dialog.querySelector("img")?.getAttribute("src")).toBe("blob:thumb-480x270");

      await act(async () => {
        resolveOriginalPromise({ url: "blob:original-1920x1080", release: releaseOriginal });
      });
      expect(dialog.querySelector("img")?.getAttribute("src")).toBe("blob:original-1920x1080");
      expect(releaseOriginal).not.toHaveBeenCalled();

      // Closing lightbox immediately releases the temporary original URL while keeping the gallery thumbnail.
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
      expect(releaseOriginal).toHaveBeenCalledTimes(1);
      expect(thumbImg.getAttribute("src")).toBe("blob:thumb-480x270");
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("releases a late-resolving original lease immediately if ImageLightbox is closed before loadOriginal settles", async () => {
    const attachment = makeAttachment("att-late");
    const releaseLate = vi.fn();
    let resolveLate!: (lease: OriginalImageLease) => void;
    const loader: ImageLoader = Object.assign(
      vi.fn(async () => "blob:thumb-late"),
      {
        peek: () => "blob:thumb-late",
        loadOriginal: vi.fn(
          () =>
            new Promise<OriginalImageLease>((resolve) => {
              resolveLate = resolve;
            }),
        ),
      },
    );

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(
          createElement(MessageImage, {
            image: { attachment },
            load: loader,
            variant: "tile",
            labels: LABELS,
          }),
        );
      });

      const frame = host.querySelector<HTMLButtonElement>("button")!;
      await act(async () => {
        frame.click();
      });
      const closeBtn = document.body.querySelector<HTMLButtonElement>(
        '[role="dialog"] button[aria-label="Close preview"]',
      )!;
      await act(async () => {
        closeBtn.click();
      });
      expect(releaseLate).not.toHaveBeenCalled();

      await act(async () => {
        resolveLate({ url: "blob:original-late", release: releaseLate });
      });
      expect(releaseLate).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
