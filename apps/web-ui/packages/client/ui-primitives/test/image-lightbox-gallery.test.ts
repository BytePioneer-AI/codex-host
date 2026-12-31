// @vitest-environment jsdom

import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import {
  ImageLightboxGalleryProvider,
  OPEN_IMAGE_LIGHTBOX_EVENT,
  dedupeAdjacentGalleryEntries,
  extractMarkdownImages,
  findGalleryEntryIndex,
  isLightboxRenderableImagePath,
  normalizeLightboxImageUrl,
  useImageLightboxGallery,
  type LightboxGalleryEntry,
} from "../src/index.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("extractMarkdownImages & path helpers", () => {
  it("recognizes browser-renderable image extensions and excludes unsupported ones", () => {
    expect(isLightboxRenderableImagePath("F:/demo/shot.PNG")).toBe(true);
    expect(isLightboxRenderableImagePath("/tmp/banner.webp?v=2#top")).toBe(true);
    expect(isLightboxRenderableImagePath("assets/icon.svg")).toBe(true);
    expect(isLightboxRenderableImagePath("photo.heic")).toBe(false);
    expect(isLightboxRenderableImagePath("scan.tiff")).toBe(false);
    expect(isLightboxRenderableImagePath("README.md")).toBe(false);
  });

  it("strips transient load query tags when normalizing image URLs", () => {
    expect(normalizeLightboxImageUrl("http://localhost:4400/api/file?path=a.png&load=3")).toBe(
      "http://localhost:4400/api/file?path=a.png",
    );
    expect(normalizeLightboxImageUrl("blob:http://localhost/abc")).toBe(
      "blob:http://localhost/abc",
    );
  });

  it("extracts embedded images and local image hyperlinks in order while skipping code blocks", () => {
    const md = [
      "See ![diagram](https://example.com/one.png) first.",
      "Compare [light](file:///F:/demo/light.png) and [dark](file:///F:/demo/dark.png).",
      "Repeat [light again](file:///F:/demo/light.png) and non-image [notes](file:///F:/demo/notes.md).",
      "Unsupported [raw](file:///F:/demo/raw.heic).",
      "```md",
      "![ignored](https://example.com/code.png)",
      "[ignored](file:///F:/demo/code.png)",
      "```",
    ].join("\n");

    const items = extractMarkdownImages(md, {
      resolveFileImage: (p) => `http://localhost:4400/api/file?path=${encodeURIComponent(p)}`,
    });

    expect(items).toHaveLength(3);
    expect(items.map((item) => item.kind)).toEqual(["embedded", "file-link", "file-link"]);
    expect(items[0]?.src).toBe("https://example.com/one.png");
    expect(items[1]?.filePath).toBe("F:/demo/light.png");
    expect(items[2]?.filePath).toBe("F:/demo/dark.png");
  });

  it("extracts shortcut reference links pointing to local image files", () => {
    const md = "See [shot]\n\n[shot]: file:///F:/demo/shot.png";
    const items = extractMarkdownImages(md, {
      resolveFileImage: (p) => `http://localhost:4400/api/file?path=${encodeURIComponent(p)}`,
    });
    expect(items).toHaveLength(1);
    expect(items[0]?.filePath).toBe("F:/demo/shot.png");
    expect(items[0]?.alt).toBe("shot");
  });

  it("deduplicates adjacent identical gallery entries and matches by key, filePath, or URL", () => {
    const entries: LightboxGalleryEntry[] = [
      { key: "att:1", src: "blob:one", alt: "one" },
      { key: "att:1", src: "blob:one", alt: "one dup" },
      {
        key: "url:http://localhost/api/file?path=F%3A%2Fa.png",
        src: "http://localhost/api/file?path=F%3A%2Fa.png",
        alt: "a.png",
        filePath: "F:/a.png",
      },
    ];
    const deduped = dedupeAdjacentGalleryEntries(entries);
    expect(deduped).toHaveLength(2);
    expect(findGalleryEntryIndex(deduped, { key: "att:1" })).toBe(0);
    expect(findGalleryEntryIndex(deduped, { filePath: "f:\\a.png" })).toBe(1);
    expect(
      findGalleryEntryIndex(deduped, { src: "http://localhost/api/file?path=F%3A%2Fa.png&load=5" }),
    ).toBe(1);
  });

  it("preserves adjacent entries sharing a relative filePath when both have distinct URLs", () => {
    const entries: LightboxGalleryEntry[] = [
      {
        key: "url:http://localhost/api/file?path=F%3A%2Fmember-a%2Fshot.png",
        src: "http://localhost/api/file?path=F%3A%2Fmember-a%2Fshot.png",
        alt: "member-a shot",
        filePath: "shot.png",
      },
      {
        key: "url:http://localhost/api/file?path=F%3A%2Fmember-b%2Fshot.png",
        src: "http://localhost/api/file?path=F%3A%2Fmember-b%2Fshot.png",
        alt: "member-b shot",
        filePath: "shot.png",
      },
      {
        key: "group-path:shot.png",
        src: "",
        alt: "lazy shot",
        filePath: "shot.png",
      },
    ];
    const deduped = dedupeAdjacentGalleryEntries(entries);
    expect(deduped).toHaveLength(2);
    expect(deduped.map((e) => e.alt)).toEqual(["member-a shot", "member-b shot"]);
  });
});

function GalleryTrigger() {
  const gallery = useImageLightboxGallery();
  return createElement(
    "button",
    {
      type: "button",
      "data-test-open-first": "",
      onClick: () => gallery?.openImage({ key: "att:1" }),
    },
    "open",
  );
}

function GalleryHarness({
  entries,
  loadLazyThird,
}: {
  entries: LightboxGalleryEntry[];
  loadLazyThird: () => Promise<string>;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  return createElement(
    ImageLightboxGalleryProvider,
    {
      containerRef,
      collectItems: () => entries,
      resolveFilePath: (p) =>
        p === "F:/demo/third.png"
          ? {
              key: "att:3",
              src: "",
              alt: "third.png",
              filePath: p,
              loadUrl: loadLazyThird,
            }
          : undefined,
      labels: {
        dialog: "Image preview",
        close: "Close",
        previous: "Previous",
        next: "Next",
        loading: "Loading…",
        failed: "Failed",
        retry: "Retry",
      },
    },
    createElement(
      "div",
      { ref: containerRef, "data-test-container": "" },
      createElement(GalleryTrigger),
      createElement("span", { "data-test-link": "" }, "third.png"),
    ),
  );
}

describe("ImageLightboxGalleryProvider", () => {
  it("navigates across the full conversation gallery with ArrowRight/ArrowLeft, leases originals, and handles dsh:open-image-lightbox", async () => {
    const releaseFirst = vi.fn();
    const releaseSecond = vi.fn();
    const loadOriginalFirst = vi.fn(async () => ({
      url: "blob:first-original",
      release: releaseFirst,
    }));
    const loadOriginalSecond = vi.fn(async () => ({
      url: "blob:second-original",
      release: releaseSecond,
    }));
    const loadLazyThird = vi.fn(async () => "blob:third-lazy");

    const entries: LightboxGalleryEntry[] = [
      {
        key: "att:1",
        src: "blob:first-thumb",
        alt: "first.png",
        loadOriginal: loadOriginalFirst,
      },
      {
        key: "att:2",
        src: "blob:second-thumb",
        alt: "second.png",
        loadOriginal: loadOriginalSecond,
      },
      {
        key: "att:3",
        src: "",
        alt: "third.png",
        filePath: "F:/demo/third.png",
        loadUrl: loadLazyThird,
      },
    ];

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(createElement(GalleryHarness, { entries, loadLazyThird }));
      });

      // Open first image through gallery context
      const openBtn = host.querySelector<HTMLButtonElement>("[data-test-open-first]")!;
      await act(async () => {
        openBtn.click();
      });

      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      expect(document.body.textContent).toContain("1 / 3");
      expect(loadOriginalFirst).toHaveBeenCalledTimes(1);
      const visible = () =>
        document.querySelector<HTMLImageElement>('[role="dialog"] img:not([hidden])');
      const original = document.querySelector<HTMLImageElement>('img[src="blob:first-original"]')!;
      const decoded = Promise.withResolvers<void>();
      original.decode = () => decoded.promise;
      await act(async () => {
        document.querySelector('img[src="blob:first-thumb"]')?.dispatchEvent(new Event("load"));
        original.dispatchEvent(new Event("load"));
      });
      expect(visible()?.src).toBe("blob:first-thumb");
      expect(document.querySelector("[data-image-annotator-trigger]")).toBeNull();
      await act(async () => decoded.resolve());
      expect(visible()?.src).toBe("blob:first-original");
      expect(document.querySelector("[data-image-annotator-trigger]")).not.toBeNull();

      // Navigate right -> second image; first original lease must be released
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      });
      expect(releaseFirst).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain("2 / 3");
      expect(loadOriginalSecond).toHaveBeenCalledTimes(1);
      expect(document.querySelector<HTMLImageElement>('[role="dialog"] img')?.src).toContain(
        "blob:second-original",
      );
      await act(async () => {
        document.querySelector('img[src="blob:second-thumb"]')?.dispatchEvent(new Event("load"));
        document
          .querySelector('img[src="blob:second-original"]')
          ?.dispatchEvent(new Event("error"));
      });
      expect(visible()?.src).toBe("blob:second-thumb");
      expect(document.querySelector('[role="status"]')).toBeNull();

      // Navigate right -> third lazily-loaded image; second lease released
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      });
      expect(releaseSecond).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain("3 / 3");
      expect(loadLazyThird).toHaveBeenCalledTimes(1);
      expect(document.querySelector<HTMLImageElement>('[role="dialog"] img')?.src).toContain(
        "blob:third-lazy",
      );
      expect(visible()).toBeNull();
      expect(document.querySelector('[role="status"]')?.textContent).toContain("Loading…");

      // Navigate left -> wraps back to second
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      });
      expect(document.body.textContent).toContain("2 / 3");

      // Close via Escape
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });

      // Scoped dsh:open-image-lightbox custom event opens third.png at index 3 / 3
      const linkSpan = host.querySelector<HTMLElement>("[data-test-link]")!;
      let prevented = false;
      await act(async () => {
        const ev = new CustomEvent(OPEN_IMAGE_LIGHTBOX_EVENT, {
          bubbles: true,
          cancelable: true,
          detail: { path: "F:/demo/third.png", alt: "third.png", returnFocusTarget: linkSpan },
        });
        linkSpan.dispatchEvent(ev);
        prevented = ev.defaultPrevented;
      });
      expect(prevented).toBe(true);
      expect(document.body.textContent).toContain("3 / 3");

      // Unsupported extension (.heic) must NOT be handled (defaultPrevented stays false)
      let heicPrevented = true;
      await act(async () => {
        const ev = new CustomEvent(OPEN_IMAGE_LIGHTBOX_EVENT, {
          bubbles: true,
          cancelable: true,
          detail: { path: "F:/demo/photo.heic" },
        });
        linkSpan.dispatchEvent(ev);
        heicPrevented = ev.defaultPrevented;
      });
      expect(heicPrevented).toBe(false);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("loads cold-cache entries with only loadOriginal in a single request and releases on close", async () => {
    const release = vi.fn();
    const deferred = Promise.withResolvers<{ url: string; release: () => void }>();
    const loadOriginal = vi.fn(() => deferred.promise);

    const entries: LightboxGalleryEntry[] = [
      {
        key: "att:1",
        src: "",
        alt: "cold.png",
        loadOriginal,
      },
    ];

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(createElement(GalleryHarness, { entries, loadLazyThird: vi.fn() }));
      });

      const openBtn = host.querySelector<HTMLButtonElement>("[data-test-open-first]")!;
      await act(async () => {
        openBtn.click();
      });

      expect(loadOriginal).toHaveBeenCalledTimes(1);
      expect(document.body.textContent).toContain("Loading…");

      await act(async () => {
        deferred.resolve({ url: "blob:cold-original", release });
        await deferred.promise;
      });

      expect(document.querySelector<HTMLImageElement>('[role="dialog"] img')?.src).toContain(
        "blob:cold-original",
      );

      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });

  it("recovers from an evicted preview src error once loadOriginal resolves", async () => {
    const release = vi.fn();
    const deferred = Promise.withResolvers<{ url: string; release: () => void }>();
    const loadOriginal = vi.fn(() => deferred.promise);

    const entries: LightboxGalleryEntry[] = [
      {
        key: "att:1",
        src: "blob:evicted-thumb",
        alt: "recovered.png",
        loadOriginal,
      },
    ];

    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);

    try {
      await act(async () => {
        root.render(createElement(GalleryHarness, { entries, loadLazyThird: vi.fn() }));
      });

      const openBtn = host.querySelector<HTMLButtonElement>("[data-test-open-first]")!;
      await act(async () => {
        openBtn.click();
      });

      const staleImg = document.querySelector<HTMLImageElement>('[role="dialog"] img');
      expect(staleImg?.src).toContain("blob:evicted-thumb");

      // An evicted thumbnail alone isn't a terminal failure while the original is pending.
      await act(async () => {
        document
          .querySelector<HTMLImageElement>('[role="dialog"] img')
          ?.dispatchEvent(new Event("error", { bubbles: false }));
      });
      expect(document.body.textContent).toContain("Loading…");
      expect(document.body.textContent).not.toContain("Failed");
      expect(document.querySelector('[role="dialog"] img:not([hidden])')).toBeNull();

      await act(async () => {
        deferred.resolve({ url: "blob:recovered-original", release });
        await deferred.promise;
      });

      const recoveredImg = document.querySelector<HTMLImageElement>('[role="dialog"] img');
      expect(recoveredImg?.src).toContain("blob:recovered-original");
      expect(document.body.textContent).not.toContain("Failed");

      await act(async () => {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      });
      expect(release).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root.unmount();
      });
      host.remove();
    }
  });
});
