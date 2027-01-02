// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import path from "node:path";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MarkdownLabels } from "../src/markdown/MarkdownText.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LABELS: MarkdownLabels = {
  code: { copyLabel: "Copy", copiedLabel: "Copied" },
  footnotes: "Footnotes",
};

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("ui-primitives lazy loading boundaries", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.resetModules();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.doUnmock("../src/markdown/katex.tsx");
    vi.doUnmock("../src/code-file-icon-artwork.ts");
    vi.doUnmock("../src/site-glyph-paths.ts");
    vi.doUnmock("../src/ImageAnnotator.tsx");
    vi.restoreAllMocks();
  });

  it("never loads KaTeX for non-math Markdown, and lazily renders raw fallback then upgrades in place for math nodes", async () => {
    const actualKatex = await vi.importActual<typeof import("../src/markdown/katex.tsx")>(
      "../src/markdown/katex.tsx",
    );
    const gate = createDeferred<typeof import("../src/markdown/katex.tsx")>();
    let katexImports = 0;

    vi.doMock("../src/markdown/katex.tsx", () => {
      katexImports += 1;
      return gate.promise;
    });

    const { MarkdownText } = await import("../src/markdown/MarkdownText.tsx");
    const { isKatexLoaded } = await import("../src/markdown/lazy-katex.tsx");

    // 1. Plain markdown without math never triggers KaTeX dynamic import.
    await act(async () => {
      root.render(
        createElement(MarkdownText, {
          text: "Hello **world** with `inlineCode` and a [link](https://example.com).",
          labels: LABELS,
        }),
      );
      await Promise.resolve();
    });
    expect(katexImports).toBe(0);
    expect(isKatexLoaded()).toBe(false);
    expect(host.querySelector(".katex")).toBeNull();

    // 2. Rendering inline math, display math, and fenced ```math renders raw fallback while loading.
    await act(async () => {
      root.render(
        createElement(MarkdownText, {
          text: "Inline $E = mc^2$ here.\n\n$$\n\\int_0^1 x^2\\,dx\n$$\n\n```math\na^2 + b^2 = c^2\n```",
          labels: LABELS,
        }),
      );
      await Promise.resolve();
    });
    expect(katexImports).toBe(1);
    expect(isKatexLoaded()).toBe(false);
    const pendingNodes = host.querySelectorAll("[data-katex-pending]");
    expect(pendingNodes).toHaveLength(3);
    expect(host.textContent).toContain("E = mc^2");
    expect(host.textContent).toContain("\\int_0^1 x^2\\,dx");
    expect(host.textContent).toContain("a^2 + b^2 = c^2");
    expect(host.querySelector(".katex")).toBeNull();

    // 3. Resolving the lazy KaTeX module swaps in rendered KaTeX markup in place without flicker.
    await act(async () => {
      gate.resolve(actualKatex);
      await gate.promise;
      await Promise.resolve();
    });
    expect(isKatexLoaded()).toBe(true);
    expect(host.querySelectorAll("[data-katex-pending]")).toHaveLength(0);
    expect(host.querySelectorAll(".katex")).toHaveLength(3);
    expect(host.querySelectorAll(".katex-display")).toHaveLength(2);
  });

  it("keeps raw math fallback cleanly when KaTeX chunk loading fails transiently and recovers on retry", async () => {
    const actualKatex = await vi.importActual<typeof import("../src/markdown/katex.tsx")>(
      "../src/markdown/katex.tsx",
    );
    let attempt = 0;

    vi.doMock("../src/markdown/katex.tsx", () => {
      attempt += 1;
      if (attempt === 1) {
        return Promise.reject(new Error("simulated chunk failure"));
      }
      return Promise.resolve(actualKatex);
    });

    const { LazyKatexMath, isKatexLoaded, loadKatex } =
      await import("../src/markdown/lazy-katex.tsx");

    await act(async () => {
      root.render(createElement(LazyKatexMath, { value: "x + 1", displayMode: false }));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(attempt).toBe(1);
    expect(isKatexLoaded()).toBe(false);
    expect(host.querySelector("[data-katex-pending]")?.textContent).toBe("x + 1");

    // Subsequent retry succeeds and upgrades the mounted math node in place.
    await act(async () => {
      await loadKatex();
    });
    expect(attempt).toBe(2);
    expect(isKatexLoaded()).toBe(true);
    expect(host.querySelector("[data-katex-pending]")).toBeNull();
    expect(host.querySelector(".katex")).not.toBeNull();
  });

  it("keeps Shiki core and ts/bash/json grammars out of eager import and re-renders CodeBlock in place once loaded", async () => {
    const highlight = await import("../src/markdown/highlight.ts");
    const { CodeBlock } = await import("../src/markdown/CodeBlock.tsx");

    expect(highlight.isHighlighterReady()).toBe(false);
    expect(highlight.supportsHighlighting("ts")).toBe(true);
    expect(highlight.supportsHighlighting("bash")).toBe(true);
    expect(highlight.supportsHighlighting("json")).toBe(true);
    // Pure language capability checks must not boot Shiki.
    expect(highlight.isHighlighterReady()).toBe(false);

    let notifications = 0;
    let resolveLoaded!: () => void;
    const loadedSignal = new Promise<void>((resolve) => {
      resolveLoaded = resolve;
    });
    const unsubscribe = highlight.subscribeGrammarLoaded(() => {
      notifications += 1;
      resolveLoaded();
    });

    try {
      // First paint renders plain monospace <pre><code> immediately while Shiki + TypeScript load asynchronously.
      act(() => {
        root.render(
          createElement(CodeBlock, {
            code: "const answer: number = 42;\n",
            lang: "ts",
            copyLabel: "Copy",
            copiedLabel: "Copied",
          }),
        );
      });

      const initialPre = host.querySelector("pre");
      expect(initialPre).not.toBeNull();
      expect(initialPre?.classList.contains("shiki")).toBe(false);
      expect(initialPre?.textContent).toBe("const answer: number = 42;");

      // Wait for async core + TypeScript grammar load and React external-store re-render.
      await act(async () => {
        await loadedSignal;
        await Promise.resolve();
      });

      expect(notifications).toBeGreaterThanOrEqual(1);
      expect(highlight.isHighlighterReady()).toBe(true);
      const highlightedPre = host.querySelector("pre.shiki");
      expect(highlightedPre).not.toBeNull();
      expect(highlightedPre?.textContent).toBe("const answer: number = 42;");

      // Shell and JSON grammars also load lazily on first request.
      await act(async () => {
        expect(highlight.highlightToHtml("echo hello", "bash")).toBeUndefined();
        expect(highlight.highlightToHtml('{"ok":true}', "json")).toBeUndefined();
        expect(await highlight.preloadGrammar("bash")).toBe(true);
        expect(await highlight.preloadGrammar("json")).toBe(true);
      });
      expect(highlight.highlightToHtml("echo hello", "bash")).toContain("shiki");
      expect(highlight.highlightToHtml('{"ok":true}', "json")).toContain("shiki");
    } finally {
      unsubscribe();
    }
  });

  it("lazy-loads CodeFileIcon artwork and SiteGlyph paths only on demand", async () => {
    const actualCodeArtwork = await vi.importActual<
      typeof import("../src/code-file-icon-artwork.ts")
    >("../src/code-file-icon-artwork.ts");
    const actualSitePaths = await vi.importActual<typeof import("../src/site-glyph-paths.ts")>(
      "../src/site-glyph-paths.ts",
    );

    const artworkGate = createDeferred<typeof import("../src/code-file-icon-artwork.ts")>();
    const siteGate = createDeferred<typeof import("../src/site-glyph-paths.ts")>();
    let artworkImports = 0;
    let siteImports = 0;

    vi.doMock("../src/code-file-icon-artwork.ts", () => {
      artworkImports += 1;
      return artworkGate.promise;
    });
    vi.doMock("../src/site-glyph-paths.ts", () => {
      siteImports += 1;
      return siteGate.promise;
    });

    const { FileTypeIcon } = await import("../src/FileTypeIcon.tsx");
    const { LinkIconMedium } = await import("../src/LinkIcon.tsx");
    const { isCodeFileArtworkLoaded } = await import("../src/CodeFileIcon.tsx");
    const { isSiteGlyphPathsLoaded } = await import("../src/SiteGlyph.tsx");

    // Traditional file icons and unknown URLs never load heavy artwork chunks.
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(FileTypeIcon, { kind: "folder", size: 20 }),
          createElement(LinkIconMedium, { kind: "url", href: "https://example.com/docs" }),
        ),
      );
      await Promise.resolve();
    });
    expect(artworkImports).toBe(0);
    expect(siteImports).toBe(0);
    expect(isCodeFileArtworkLoaded()).toBe(false);
    expect(isSiteGlyphPathsLoaded()).toBe(false);

    // Code file icon + known external site render sized fallbacks immediately while chunks load.
    await act(async () => {
      root.render(
        createElement(
          "div",
          null,
          createElement(FileTypeIcon, { path: "src/index.ts", size: 20 }),
          createElement(LinkIconMedium, { kind: "url", href: "https://github.com/org/repo" }),
        ),
      );
      await Promise.resolve();
    });
    expect(artworkImports).toBe(1);
    expect(siteImports).toBe(1);
    expect(host.querySelector("svg[data-code-icon-pending]")).not.toBeNull();
    // Known URL renders globe fallback SVG (16x16 viewBox) until brand path resolves.
    expect(host.querySelector('svg[viewBox="-2 -2 28 28"]')).toBeNull();

    // Resolving both chunks upgrades icons in place.
    await act(async () => {
      artworkGate.resolve(actualCodeArtwork);
      siteGate.resolve(actualSitePaths);
      await Promise.all([artworkGate.promise, siteGate.promise]);
      await Promise.resolve();
    });
    expect(isCodeFileArtworkLoaded()).toBe(true);
    expect(isSiteGlyphPathsLoaded()).toBe(true);
    expect(host.querySelector("svg[data-code-icon-pending]")).toBeNull();
    const siteSvg = host.querySelector('svg[viewBox="-2 -2 28 28"]');
    expect(siteSvg).not.toBeNull();
    expect(siteSvg?.querySelector("path")?.getAttribute("d")).toBe(
      actualSitePaths.SITE_GLYPH_PATHS.github,
    );
  });

  it("keeps heavy renderers and artwork out of eager static imports in ui-primitives", () => {
    const srcDir = path.resolve(import.meta.dirname, "../src");
    const eagerFiles = [
      "index.ts",
      "FileTypeIcon.tsx",
      "CodeFileIcon.tsx",
      "LinkIcon.tsx",
      "SiteGlyph.tsx",
      "markdown/MarkdownText.tsx",
      "markdown/render.tsx",
      "markdown/lazy-katex.tsx",
      "markdown/highlight.ts",
    ];
    const forbiddenStaticImports = [
      /^\s*import\s+(?!type\b).*["']katex["']/m,
      /^\s*import\s+["']katex\/dist\/katex\.min\.css["']/m,
      /^\s*import\s+(?!type\b).*["']shiki\/core["']/m,
      /^\s*import\s+(?!type\b).*["']shiki\/engine\/javascript["']/m,
      /^\s*import\s+(?!type\b).*["']@shikijs\/langs\//m,
      /^\s*import\s+(?!type\b).*["']simple-icons["']/m,
      /^\s*import\s+(?!type\b).*["']\.\/code-file-icon-artwork\.ts["']/m,
      /^\s*import\s+(?!type\b).*["']\.\/site-glyph-paths\.ts["']/m,
      /^\s*import\s+(?!type\b).*["']\.\/katex\.tsx["']/m,
    ];

    for (const rel of eagerFiles) {
      const source = readFileSync(path.join(srcDir, rel), "utf8");
      for (const pattern of forbiddenStaticImports) {
        expect(source, `${rel} must not match eager import ${pattern}`).not.toMatch(pattern);
      }
    }
  });

  it("does not dynamically import ImageAnnotator on ImageLightbox open until the user clicks Annotate", async () => {
    const actualAnnotator = await vi.importActual<typeof import("../src/ImageAnnotator.tsx")>(
      "../src/ImageAnnotator.tsx",
    );
    const gate = createDeferred<typeof import("../src/ImageAnnotator.tsx")>();
    let annotatorImports = 0;

    vi.doMock("../src/ImageAnnotator.tsx", () => {
      annotatorImports += 1;
      return gate.promise;
    });

    const originalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);

    try {
      const { ImageLightbox } = await import("../src/ImageLightbox.tsx");
      const onClose = vi.fn();

      await act(async () => {
        root.render(
          createElement(ImageLightbox, {
            src: "data:image/png;base64,iVBORw0KGgo=",
            alt: "preview.png",
            labels: {
              dialog: "Image preview",
              close: "Close preview",
              annotator: { annotate: "标注" },
            },
            annotate: { fileName: "preview.png", onInsert: () => true },
            onClose,
          }),
        );
        await Promise.resolve();
      });

      // Plain preview renders the image, Download/Copy, and Annotate button without fetching ImageAnnotator.
      expect(annotatorImports).toBe(0);
      expect(document.querySelector('[role="dialog"] img')).not.toBeNull();
      expect(document.querySelector('[role="toolbar"]')).toBeNull();
      const downloadBtn = document.querySelector<HTMLButtonElement>(
        '[data-lightbox-action="download"]',
      );
      const copyBtn = document.querySelector<HTMLButtonElement>('[data-lightbox-action="copy"]');
      expect(downloadBtn).not.toBeNull();
      expect(copyBtn).not.toBeNull();
      const trigger = document.querySelector<HTMLButtonElement>("[data-image-annotator-trigger]");
      expect(trigger?.textContent).toBe("标注");

      // Using first-layer Download and Copy must NEVER trigger lazy loading of ImageAnnotator.
      await act(async () => {
        downloadBtn!.click();
        copyBtn!.click();
        await Promise.resolve();
      });
      expect(annotatorImports).toBe(0);

      // Clicking Annotate triggers the lazy import and mounts the annotator once resolved.
      await act(async () => {
        trigger!.click();
        await Promise.resolve();
      });
      expect(annotatorImports).toBe(1);

      await act(async () => {
        gate.resolve(actualAnnotator);
        await gate.promise;
        await Promise.resolve();
      });
      expect(document.querySelector('[role="toolbar"]')).not.toBeNull();
      expect(document.querySelector("[data-image-annotator-canvas]")).not.toBeNull();
    } finally {
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it("degrades ImageAnnotator chunk load failure cleanly inside optional preload scope without breaking preview", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const originalResizeObserver = globalThis.ResizeObserver;
    class FakeResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

    let observedOptionalActiveDuringPreloadError = false;
    let observedPreloadDefaultPrevented = true;
    const { isOptionalChunkPreloadActive } = await import("../src/optional-chunk-preload.ts");
    const onPreloadError = (event: Event) => {
      observedOptionalActiveDuringPreloadError = isOptionalChunkPreloadActive(window);
      observedPreloadDefaultPrevented = event.defaultPrevented;
    };
    window.addEventListener("vite:preloadError", onPreloadError);

    vi.doMock("../src/ImageAnnotator.tsx", () => {
      const preloadEvent = new Event("vite:preloadError", { cancelable: true });
      const err = new TypeError("Importing a module script failed.");
      (preloadEvent as Event & { payload?: unknown }).payload = err;
      window.dispatchEvent(preloadEvent);
      return Promise.reject(err);
    });

    try {
      const { ImageLightbox } = await import("../src/ImageLightbox.tsx");
      const onClose = vi.fn();

      await act(async () => {
        root.render(
          createElement(ImageLightbox, {
            src: "data:image/png;base64,iVBORw0KGgo=",
            alt: "stale-chunk.png",
            labels: { dialog: "Image preview", close: "Close preview" },
            annotate: { fileName: "stale-chunk.png", onInsert: () => true },
            onClose,
          }),
        );
        await Promise.resolve();
      });

      const trigger = document.querySelector<HTMLButtonElement>("[data-image-annotator-trigger]");
      expect(trigger).not.toBeNull();

      await act(async () => {
        trigger!.click();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      expect(observedOptionalActiveDuringPreloadError).toBe(true);
      expect(observedPreloadDefaultPrevented).toBe(false);
      expect(isOptionalChunkPreloadActive(window)).toBe(false);

      // Plain image preview and close button remain intact and usable after degradation.
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog?.hasAttribute("data-image-annotator-native")).toBe(false);
      expect(dialog?.querySelector("img")?.getAttribute("src")).toBe(
        "data:image/png;base64,iVBORw0KGgo=",
      );
      expect(document.querySelector('[role="toolbar"]')).toBeNull();

      const closeBtn = dialog?.querySelector<HTMLButtonElement>('[aria-label="Close preview"]');
      expect(closeBtn).not.toBeNull();
      await act(async () => {
        closeBtn!.click();
      });
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("vite:preloadError", onPreloadError);
      globalThis.ResizeObserver = originalResizeObserver;
      errorSpy.mockRestore();
    }
  });
});
