// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type * as Md from "mdast";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  ImageLightboxGalleryProvider,
  type LightboxGalleryEntry,
} from "../src/ImageLightboxGallery.tsx";
import { MarkdownDelegateProvider } from "../src/markdown/MarkdownDelegate.tsx";
import { serializeTableForClipboard } from "../src/markdown/MarkdownTable.tsx";
import { MarkdownText, type MarkdownLabels } from "../src/markdown/MarkdownText.tsx";
import {
  isAutoPreviewableLocalImagePath,
  normalizeLocalImagePreviewPath,
  planLocalImagePreviews,
  type LocalImagePreviewItem,
} from "../src/markdown/local-image-previews.ts";
import { parseGfmWithMath } from "../src/markdown/parse.ts";
import { collectReferenceTargets, createReferenceTargets } from "../src/markdown/render.tsx";

const LABELS: MarkdownLabels = {
  code: { copyLabel: "Copy", copiedLabel: "Copied" },
  footnotes: "Footnotes",
};

const IMAGE_LABELS = {
  open: "Open image",
  loading: "Loading image",
  failed: "Failed to load image",
  dialog: "Image preview",
  close: "Close",
};

const GALLERY_LABELS = {
  ...IMAGE_LABELS,
  previous: "Previous",
  next: "Next",
};

beforeAll(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});

function planFromMarkdown(markdown: string): {
  readonly root: Md.Root;
  readonly plan: ReadonlyMap<Md.Nodes, readonly LocalImagePreviewItem[]>;
} {
  const root = parseGfmWithMath(markdown);
  const targets = createReferenceTargets();
  collectReferenceTargets(root.children, targets);
  return { root, plan: planLocalImagePreviews(root, targets.definitions) };
}

describe("local-image-previews AST planner", () => {
  it("enforces the PNG/JPEG/JPG/WebP/GIF whitelist and excludes SVG, remote URLs, and non-images", () => {
    expect(isAutoPreviewableLocalImagePath("/tmp/a.png")).toBe(true);
    expect(isAutoPreviewableLocalImagePath("./b.JPG")).toBe(true);
    expect(isAutoPreviewableLocalImagePath("dir/c.jpeg")).toBe(true);
    expect(isAutoPreviewableLocalImagePath("C:/shots/d.webp")).toBe(true);
    expect(isAutoPreviewableLocalImagePath("/tmp/e.gif")).toBe(true);

    expect(isAutoPreviewableLocalImagePath("/tmp/vector.svg")).toBe(false);
    expect(isAutoPreviewableLocalImagePath("/tmp/photo.heic")).toBe(false);
    expect(isAutoPreviewableLocalImagePath("/tmp/notes.md")).toBe(false);
    expect(isAutoPreviewableLocalImagePath("/tmp/.png")).toBe(false);
    expect(isAutoPreviewableLocalImagePath("https://example.com/a.png")).toBe(false);
    expect(isAutoPreviewableLocalImagePath("//server/share/a.png")).toBe(false);
  });

  it("normalizes equivalent relative, POSIX, and Windows paths for deduplication", () => {
    expect(normalizeLocalImagePreviewPath("./a.png")).toBe("a.png");
    expect(normalizeLocalImagePreviewPath("././dir/./a.png")).toBe("dir/a.png");
    expect(normalizeLocalImagePreviewPath("/tmp//a.png")).toBe("/tmp/a.png");
    expect(normalizeLocalImagePreviewPath("/C:/Users/Test/Shot.PNG")).toBe(
      "c:/users/test/shot.png",
    );
    expect(normalizeLocalImagePreviewPath("C:\\Users\\Test\\Shot.PNG")).toBe(
      "c:/users/test/shot.png",
    );
  });

  it("plans paragraph links across absolute, relative, file:/// URIs, inline-code labels, and references while excluding non-eligible syntax", () => {
    const md = [
      "Check [abs](/tmp/one.png), [rel](./two.webp), [uri](file:///tmp/three.jpeg), [`four.gif`](/tmp/four.gif), and [ref][img5].",
      "",
      "Ignored: [remote](https://example.com/r.png), [svg](/tmp/icon.svg), [doc](/tmp/readme.md), `/tmp/code.png`, /tmp/bare.png, and [@bot](group-member://bot).",
      "",
      "[img5]: /tmp/five.jpg",
    ].join("\n");

    const { root, plan } = planFromMarkdown(md);
    const firstParagraph = root.children[0]!;
    const secondParagraph = root.children[1]!;

    expect(plan.get(firstParagraph)?.map((item) => item.path)).toEqual([
      "/tmp/one.png",
      "./two.webp",
      "/tmp/three.jpeg",
      "/tmp/four.gif",
      "/tmp/five.jpg",
    ]);
    expect(plan.get(firstParagraph)?.[3]?.alt).toBe("four.gif");
    expect(plan.has(secondParagraph)).toBe(false);
  });

  it("suppresses link previews when an explicit Markdown image appears earlier OR later in the message, and deduplicates across blocks", () => {
    const md = [
      "Earlier link [before](/tmp/before.png) and [shared](./shared.png).",
      "",
      "Second paragraph repeats [shared again](shared.png) and links [after](file:///tmp/after.png).",
      "",
      "![Explicit after](/tmp/after.png)",
      "",
      "![Explicit before](file:///tmp/before.png)",
    ].join("\n");

    const { root, plan } = planFromMarkdown(md);
    expect(plan.get(root.children[0]!)?.map((item) => item.path)).toEqual(["./shared.png"]);
    expect(plan.has(root.children[1]!)).toBe(false);
    expect(plan.size).toBe(1);
  });

  it("assigns tight, nested, and task list item links strictly to each item's own paragraph without parent-child duplication", () => {
    const md = [
      "- Parent item [parent](/tmp/parent.png)",
      "  - Child item [child](/tmp/child.png)",
      "- [x] Task item [task](/tmp/task.webp)",
    ].join("\n");

    const { root, plan } = planFromMarkdown(md);
    const list = root.children[0] as Md.List;
    const parentLi = list.children[0]!;
    const parentPara = parentLi.children[0]!;
    const nestedList = parentLi.children[1] as Md.List;
    const childPara = nestedList.children[0]!.children[0]!;
    const taskPara = list.children[1]!.children[0]!;

    expect(plan.get(parentPara)?.map((item) => item.path)).toEqual(["/tmp/parent.png"]);
    expect(plan.get(childPara)?.map((item) => item.path)).toEqual(["/tmp/child.png"]);
    expect(plan.get(taskPara)?.map((item) => item.path)).toEqual(["/tmp/task.webp"]);
    expect(plan.size).toBe(3);
  });

  it("collects table cell image links onto the table node without duplicating inside cells", () => {
    const md = [
      "| State | Screenshot |",
      "| --- | --- |",
      "| Before | [before](/tmp/before.png) |",
      "| After | [after](/tmp/after.png) and [dup](/tmp/before.png) |",
    ].join("\n");

    const { root, plan } = planFromMarkdown(md);
    const table = root.children[0]!;
    expect(table.type).toBe("table");
    expect(plan.get(table)?.map((item) => item.path)).toEqual([
      "/tmp/before.png",
      "/tmp/after.png",
    ]);
    expect(plan.size).toBe(1);
  });

  it("skips pure-image wrapper anchors so explicit images inside links do not generate duplicate previews", () => {
    const md = "[![thumb](/tmp/thumb.png)](/tmp/full.png)";
    const { plan } = planFromMarkdown(md);
    expect(plan.size).toBe(0);
  });
});

describe("MarkdownText localImagePreviews integration", () => {
  let container: HTMLDivElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;
  const originalIO = globalThis.IntersectionObserver;

  afterEach(() => {
    if (root !== null) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    if (originalIO === undefined) {
      delete (globalThis as Record<string, unknown>).IntersectionObserver;
    } else {
      globalThis.IntersectionObserver = originalIO;
    }
    vi.restoreAllMocks();
  });

  function mount(node: ReturnType<typeof createElement>): HTMLDivElement {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root!.render(node);
    });
    return container;
  }

  function installMockIntersectionObserver() {
    const instances: {
      readonly callback: IntersectionObserverCallback;
      readonly elements: Set<Element>;
      readonly rootMargin: string | undefined;
    }[] = [];

    class MockIntersectionObserver implements IntersectionObserver {
      readonly root: Element | Document | null = null;
      readonly rootMargin: string;
      readonly thresholds: readonly number[] = [0];
      private readonly record: (typeof instances)[number];

      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        this.rootMargin = options?.rootMargin ?? "";
        this.record = { callback, elements: new Set(), rootMargin: options?.rootMargin };
        instances.push(this.record);
      }

      observe(target: Element): void {
        this.record.elements.add(target);
      }
      unobserve(target: Element): void {
        this.record.elements.delete(target);
      }
      disconnect(): void {
        this.record.elements.clear();
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }

    globalThis.IntersectionObserver =
      MockIntersectionObserver as unknown as typeof IntersectionObserver;

    return {
      instances,
      triggerAll(isIntersecting: boolean) {
        for (const inst of instances) {
          const entries = Array.from(inst.elements).map(
            (target) => ({ target, isIntersecting }) as IntersectionObserverEntry,
          );
          if (entries.length > 0) {
            inst.callback(entries, {} as IntersectionObserver);
          }
        }
      },
    };
  }

  it("stays completely inactive when localImagePreviews is omitted, false, streaming, or fileImages is absent", () => {
    const resolve = vi.fn((p: string) => `blob:${p}`);
    const md = "See [shot](/tmp/shot.png).";

    const host1 = mount(
      createElement(
        MarkdownDelegateProvider,
        { openFile: vi.fn(), fileImages: { resolve, labels: IMAGE_LABELS } },
        createElement(MarkdownText, { text: md, labels: LABELS }),
      ),
    );
    expect(host1.querySelector("[data-local-image-previews]")).toBeNull();
    expect(host1.querySelector("[data-local-image-previews-pending]")).toBeNull();
    act(() => root!.unmount());
    root = null;
    host1.remove();

    const host2 = mount(
      createElement(
        MarkdownDelegateProvider,
        { openFile: vi.fn(), fileImages: { resolve, labels: IMAGE_LABELS } },
        createElement(MarkdownText, {
          text: md,
          streaming: true,
          localImagePreviews: true,
          labels: LABELS,
        }),
      ),
    );
    expect(host2.querySelector("[data-local-image-previews]")).toBeNull();
    act(() => root!.unmount());
    root = null;
    host2.remove();

    const host3 = mount(
      createElement(
        MarkdownDelegateProvider,
        { openFile: vi.fn() },
        createElement(MarkdownText, {
          text: md,
          localImagePreviews: true,
          labels: LABELS,
        }),
      ),
    );
    expect(host3.querySelector("[data-local-image-previews]")).toBeNull();
  });

  it("defers fileImages.resolve until IntersectionObserver enters viewport and caps visible tiles at 3 with +N badge", () => {
    const io = installMockIntersectionObserver();
    const resolve = vi.fn((p: string) => `blob:${p}`);
    const md = [
      "Gallery [1](/tmp/1.png) [2](/tmp/2.png) [3](/tmp/3.png) [4](/tmp/4.png) [5](/tmp/5.png).",
    ].join("\n");

    const host = mount(
      createElement(
        MarkdownDelegateProvider,
        { fileImages: { resolve, labels: IMAGE_LABELS } },
        createElement(MarkdownText, {
          text: md,
          localImagePreviews: true,
          labels: LABELS,
        }),
      ),
    );

    // Before intersecting: sentinel is present and resolve has NOT been invoked.
    expect(host.querySelector("[data-local-image-previews-pending]")).not.toBeNull();
    expect(resolve).not.toHaveBeenCalled();

    // Enter viewport: only first 3 items are resolved, and 3rd tile carries +2 badge.
    act(() => {
      io.triggerAll(true);
    });

    expect(resolve).toHaveBeenCalledTimes(3);
    expect(resolve.mock.calls.map((c) => c[0])).toEqual(["/tmp/1.png", "/tmp/2.png", "/tmp/3.png"]);
    const tiles = host.querySelectorAll("[data-local-image-preview-tile]");
    expect(tiles).toHaveLength(3);
    expect(host.querySelector("[data-local-image-overflow='2']")?.textContent).toBe("+2");
  });

  it("handles async undefined RPC resolution without error chrome and silently hides images that fail to decode", () => {
    delete (globalThis as Record<string, unknown>).IntersectionObserver;
    const openFile = vi.fn();
    let resolvedUrl: string | undefined = undefined;
    const makeTree = (version: number) =>
      createElement(
        MarkdownDelegateProvider,
        {
          openFile,
          fileImages: {
            scopeKey: "room-1",
            resolve: () => resolvedUrl,
            labels: IMAGE_LABELS,
          },
        },
        createElement(MarkdownText, {
          key: "same",
          text: "Check [shot](/tmp/shot.png) right here.",
          localImagePreviews: true,
          labels: LABELS,
          // Keep props stable while delegate updates.
          ...(version >= 0 ? {} : {}),
        }),
      );

    const host = mount(makeTree(0));
    // Cache miss returns undefined -> no error text, no broken image, prose link preserved.
    expect(host.querySelector("[data-local-image-previews]")).toBeNull();
    expect(host.textContent).not.toContain(IMAGE_LABELS.failed);
    expect(host.textContent).toContain("shot");

    // Async RPC resolves -> preview appears.
    resolvedUrl = "blob:rpc-shot-1";
    act(() => {
      root!.render(makeTree(1));
    });
    const img = host.querySelector("img");
    expect(img?.getAttribute("src")).toBe("blob:rpc-shot-1");

    // Image decode fails -> tile and strip silently disappear, prose link remains intact.
    act(() => {
      img!.dispatchEvent(new Event("error"));
    });
    expect(host.querySelector("[data-local-image-previews]")).toBeNull();
    expect(host.textContent).not.toContain(IMAGE_LABELS.failed);
    expect(host.textContent).toContain("shot");
  });

  it("places table previews outside MarkdownTable without affecting table clipboard serialization", () => {
    delete (globalThis as Record<string, unknown>).IntersectionObserver;
    const md = [
      "| Item | Preview |",
      "| --- | --- |",
      "| Shot | [shot](/tmp/table-shot.png) |",
    ].join("\n");

    const host = mount(
      createElement(
        MarkdownDelegateProvider,
        {
          openFile: vi.fn(),
          fileImages: {
            resolve: (p) => `blob:${p}`,
            labels: IMAGE_LABELS,
          },
        },
        createElement(MarkdownText, {
          text: md,
          localImagePreviews: true,
          labels: LABELS,
        }),
      ),
    );

    const table = host.querySelector("table")!;
    const strip = host.querySelector("[data-local-image-previews='single']")!;
    expect(strip).not.toBeNull();
    expect(table.contains(strip)).toBe(false);
    expect(serializeTableForClipboard(table).text).toBe(
      ["| Item | Preview |", "| --- | --- |", "| Shot | shot |"].join("\n"),
    );
  });

  it("preserves task-list checkbox inline and keeps nested list previews isolated per item", () => {
    delete (globalThis as Record<string, unknown>).IntersectionObserver;
    const md = ["- [x] Parent [parent](/tmp/parent.png)", "  - Child [child](/tmp/child.png)"].join(
      "\n",
    );

    const host = mount(
      createElement(
        MarkdownDelegateProvider,
        {
          openFile: vi.fn(),
          fileImages: {
            resolve: (p) => `blob:${p}`,
            labels: IMAGE_LABELS,
          },
        },
        createElement(MarkdownText, {
          text: md,
          localImagePreviews: true,
          labels: LABELS,
        }),
      ),
    );

    const topLi = host.querySelector("ul > li")!;
    const nestedLi = topLi.querySelector("ul > li")!;
    expect(topLi.querySelector("input[type='checkbox']")?.hasAttribute("checked")).toBe(true);

    const allTiles = host.querySelectorAll("[data-local-image-preview-tile]");
    expect(allTiles).toHaveLength(2);
    expect(allTiles[0]?.getAttribute("data-local-image-path")).toBe("/tmp/parent.png");
    expect(allTiles[1]?.getAttribute("data-local-image-path")).toBe("/tmp/child.png");
    expect(nestedLi.contains(allTiles[1]!)).toBe(true);
    expect(nestedLi.contains(allTiles[0]!)).toBe(false);
  });

  it("opens ImageLightboxGallery using resolveGalleryTarget identity (e.g. group-path: key)", () => {
    delete (globalThis as Record<string, unknown>).IntersectionObserver;
    const entries: LightboxGalleryEntry[] = [
      {
        key: "group-path:/workspace/a/first.png",
        src: "blob:first",
        alt: "first",
        filePath: "/workspace/a/first.png",
      },
      {
        key: "group-path:/workspace/a/second.png",
        src: "blob:second",
        alt: "second",
        filePath: "/workspace/a/second.png",
      },
    ];

    const host = mount(
      createElement(
        ImageLightboxGalleryProvider,
        {
          collectItems: () => entries,
          labels: GALLERY_LABELS,
        },
        createElement(
          MarkdownDelegateProvider,
          {
            fileImages: {
              resolve: (p) => (p === "./second.png" ? "blob:transient-preview-2" : undefined),
              resolveGalleryTarget: (p) =>
                p === "./second.png"
                  ? {
                      key: "group-path:/workspace/a/second.png",
                      filePath: "/workspace/a/second.png",
                    }
                  : undefined,
              labels: IMAGE_LABELS,
            },
          },
          createElement(MarkdownText, {
            text: "Inspect [second](./second.png).",
            localImagePreviews: true,
            labels: LABELS,
          }),
        ),
      ),
    );

    const img = host.querySelector("img")!;
    act(() => {
      img.dispatchEvent(new Event("load"));
    });

    const button = host.querySelector<HTMLButtonElement>("[data-local-image-preview-tile]")!;
    act(() => {
      button.click();
    });

    const dialog = document.body.querySelector("[role='dialog']");
    expect(dialog).not.toBeNull();
    // Counter proves gallery matched entry #2 out of 2 by stable `group-path:` key rather than appending a 3rd fallback entry.
    expect(dialog?.textContent).toContain("2 / 2");
  });
});
