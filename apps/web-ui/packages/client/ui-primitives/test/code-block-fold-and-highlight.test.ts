// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CodeBlock, FOLD_LINE_THRESHOLD, FOLD_PREVIEW_LINES } from "../src/markdown/CodeBlock.tsx";
import {
  HIGHLIGHT_HTML_CACHE_MAX_ENTRIES,
  HIGHLIGHT_LINES_CACHE_MAX_BYTES,
  HIGHLIGHT_LINES_CACHE_MAX_ENTRIES,
  HighlightHtmlCache,
  HighlightLinesCache,
  MAX_HIGHLIGHT_CHARS,
  MAX_HIGHLIGHT_LINES,
  StreamingHighlightSession,
  getHighlightHtmlCacheStats,
  getHighlightLinesCacheStats,
  highlightLines,
  highlightToHtml,
  preloadGrammar,
  resetHighlightHtmlCache,
} from "../src/markdown/highlight.ts";
import {
  KATEX_CACHE_MAX_ENTRIES,
  getKatexCacheSize,
  renderTexToReact,
  resetKatexCache,
} from "../src/markdown/katex.tsx";
import { MermaidBlock } from "../src/markdown/MermaidBlock.tsx";
import { MarkdownDelegateProvider } from "../src/markdown/MarkdownDelegate.tsx";
import { MarkdownText } from "../src/markdown/MarkdownText.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function makeLines(count: number, prefix = "const line"): string {
  return Array.from({ length: count }, (_, index) => `${prefix}_${index + 1} = ${index + 1};`).join(
    "\n",
  );
}

describe("highlight budget guard and bounded HTML LRU", () => {
  beforeAll(async () => {
    expect(await preloadGrammar("ts")).toBe(true);
  });

  beforeEach(() => {
    resetHighlightHtmlCache();
  });

  it("skips Shiki tokenization when exceeding MAX_HIGHLIGHT_CHARS or MAX_HIGHLIGHT_LINES", () => {
    const tooManyChars = `const s = "${"a".repeat(MAX_HIGHLIGHT_CHARS)}";`;
    expect(tooManyChars.length).toBeGreaterThan(MAX_HIGHLIGHT_CHARS);
    expect(highlightToHtml(tooManyChars, "ts")).toBeUndefined();
    expect(highlightLines(tooManyChars, "ts")).toBeUndefined();
    expect(new StreamingHighlightSession().updateFrame(tooManyChars, "ts")).toBeUndefined();
    expect(getHighlightHtmlCacheStats().entries).toBe(0);

    const tooManyLines = Array.from({ length: MAX_HIGHLIGHT_LINES + 1 }, () => "x").join("\n");
    expect(highlightToHtml(tooManyLines, "ts")).toBeUndefined();
    expect(highlightLines(tooManyLines, "ts")).toBeUndefined();
    expect(new StreamingHighlightSession().updateFrame(tooManyLines, "ts")).toBeUndefined();
    expect(getHighlightHtmlCacheStats().entries).toBe(0);

    // Exact line limit (with or without a single trailing newline) still highlights.
    const exactLineLimit = Array.from({ length: MAX_HIGHLIGHT_LINES }, () => "x").join("\n");
    expect(highlightLines(exactLineLimit, "ts")).toHaveLength(MAX_HIGHLIGHT_LINES);
    expect(highlightLines(`${exactLineLimit}\n`, "ts")).toHaveLength(MAX_HIGHLIGHT_LINES);

    // A streaming session that grows past the line limit resets to plain-text fallback.
    const session = new StreamingHighlightSession();
    expect(session.updateFrame("const a = 1;\n", "ts")).toBeDefined();
    expect(session.updateFrame(tooManyLines, "ts")).toBeUndefined();
  });

  it("caches highlightToHtml results by resolved grammar and enforces entry capacity", () => {
    const first = highlightToHtml("const answer = 42;", "ts");
    expect(first).toContain("shiki");
    expect(getHighlightHtmlCacheStats().entries).toBe(1);

    // Equivalent alias resolves to the same grammar key and hits cache without growing entries.
    const second = highlightToHtml("const answer = 42;", "typescript");
    expect(second).toBe(first);
    expect(getHighlightHtmlCacheStats().entries).toBe(1);

    // Filling beyond HIGHLIGHT_HTML_CACHE_MAX_ENTRIES evicts oldest entries.
    for (let index = 0; index < HIGHLIGHT_HTML_CACHE_MAX_ENTRIES + 5; index += 1) {
      expect(highlightToHtml(`const n = ${index};`, "ts")).toContain("shiki");
    }
    expect(getHighlightHtmlCacheStats().entries).toBe(HIGHLIGHT_HTML_CACHE_MAX_ENTRIES);
  });

  it("enforces LRU ordering and byte budgets in HighlightHtmlCache", () => {
    const byCount = new HighlightHtmlCache(2, 1024);
    byCount.set("a", "<pre>a</pre>");
    byCount.set("b", "<pre>b</pre>");
    // Promote "a" to most-recently-used so "b" is evicted next.
    expect(byCount.get("a")).toBe("<pre>a</pre>");
    byCount.set("c", "<pre>c</pre>");
    expect(byCount.size).toBe(2);
    expect(byCount.get("a")).toBe("<pre>a</pre>");
    expect(byCount.get("b")).toBeUndefined();
    expect(byCount.get("c")).toBe("<pre>c</pre>");

    // Byte budget evicts oldest entries and ignores single entries larger than the budget.
    const byBytes = new HighlightHtmlCache(10, 64);
    byBytes.set("k1", "1234567890"); // (2 + 10) * 2 = 24 bytes
    byBytes.set("k2", "1234567890"); // +24 = 48 bytes
    byBytes.set("k3", "1234567890"); // +24 = 72 > 64 -> evicts k1 -> 48 bytes
    expect(byBytes.get("k1")).toBeUndefined();
    expect(byBytes.get("k2")).toBe("1234567890");
    expect(byBytes.get("k3")).toBe("1234567890");
    expect(byBytes.bytes).toBeLessThanOrEqual(64);

    byBytes.set("huge", "x".repeat(40)); // (4 + 40) * 2 = 88 > 64 -> skipped
    expect(byBytes.get("huge")).toBeUndefined();
    expect(byBytes.size).toBe(2);

    // HighlightLinesCache enforces both LRU order and byte budget.
    expect(HIGHLIGHT_LINES_CACHE_MAX_BYTES).toBe(16 * 1024 * 1024);
    const sampleLine = [[{ text: "const x = 1;", style: { color: "var(--shiki-token-keyword)" } }]];
    const probeLines = new HighlightLinesCache(10, 1024 * 1024);
    probeLines.set("l1", sampleLine);
    const oneLineBytes = probeLines.bytes;
    expect(oneLineBytes).toBeGreaterThan(0);

    const boundedLines = new HighlightLinesCache(10, oneLineBytes * 2);
    boundedLines.set("l1", sampleLine);
    boundedLines.set("l2", sampleLine);
    expect(boundedLines.get("l1")).toBe(sampleLine);
    boundedLines.set("l3", sampleLine);
    expect(boundedLines.size).toBe(2);
    expect(boundedLines.bytes).toBeLessThanOrEqual(oneLineBytes * 2);
    expect(boundedLines.get("l1")).toBe(sampleLine);
    expect(boundedLines.get("l2")).toBeUndefined();
    expect(boundedLines.get("l3")).toBe(sampleLine);
  });

  it("caches highlightLines and renderTexToReact with bounded 200-entry LRUs and gates MermaidBlock on IntersectionObserver", async () => {
    resetKatexCache();
    const linesA = highlightLines("const x = 1;\nconst y = 2;", "ts");
    const linesB = highlightLines("const x = 1;\nconst y = 2;", "typescript");
    expect(linesA).toBeDefined();
    expect(linesB).toBe(linesA);
    expect(getHighlightLinesCacheStats().entries).toBe(1);
    for (let i = 0; i < HIGHLIGHT_LINES_CACHE_MAX_ENTRIES + 4; i += 1) {
      expect(highlightLines(`const v = ${i};`, "ts")).toBeDefined();
    }
    expect(getHighlightLinesCacheStats().entries).toBe(HIGHLIGHT_LINES_CACHE_MAX_ENTRIES);

    const tex1 = renderTexToReact("E = mc^2", false);
    const tex2 = renderTexToReact("E = mc^2", false);
    const texDisplay = renderTexToReact("E = mc^2", true);
    expect(tex2).toBe(tex1);
    expect(texDisplay).not.toBe(tex1);
    expect(getKatexCacheSize()).toBe(2);
    for (let i = 0; i < KATEX_CACHE_MAX_ENTRIES + 3; i += 1) {
      renderTexToReact(`x_${i}`, false);
    }
    expect(getKatexCacheSize()).toBe(KATEX_CACHE_MAX_ENTRIES);

    const OriginalIO = globalThis.IntersectionObserver;
    const observed = new Set<Element>();
    let ioCallback: IntersectionObserverCallback | undefined;
    let observedRoot: Element | Document | null | undefined;
    class MockIO implements IntersectionObserver {
      readonly root: Element | Document | null;
      readonly rootMargin = "600px 0px";
      readonly thresholds = [0];
      constructor(cb: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        ioCallback = cb;
        this.root = options?.root ?? null;
        observedRoot = this.root;
      }
      observe(el: Element): void {
        observed.add(el);
      }
      unobserve(el: Element): void {
        observed.delete(el);
      }
      disconnect(): void {
        observed.clear();
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }
    globalThis.IntersectionObserver = MockIO as unknown as typeof IntersectionObserver;
    const mermaidHost = document.createElement("div");
    mermaidHost.setAttribute("data-group-timeline-scroll", "");
    document.body.appendChild(mermaidHost);
    const mermaidRoot = createRoot(mermaidHost);
    try {
      // >50k code sets error state synchronously once nearViewport activates;
      // while offscreen it stays gated behind [data-mermaid-pending] with 0 error status!
      const hugeMermaid = `graph TD\n${"A-->B\n".repeat(10_000)}`;
      await act(async () => {
        mermaidRoot.render(
          createElement(
            MermaidBlock,
            { code: hugeMermaid },
            createElement("pre", { "data-fallback": "" }, "source"),
          ),
        );
      });
      expect(mermaidHost.querySelector("[data-mermaid-pending]")).not.toBeNull();
      expect(mermaidHost.querySelector('[role="status"]')).toBeNull();
      expect(observed.size).toBe(1);
      expect(observedRoot).toBe(mermaidHost);

      const target = [...observed][0]!;
      await act(async () => {
        ioCallback?.(
          [{ target, isIntersecting: true } as unknown as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      });
      expect(mermaidHost.querySelector("[data-mermaid-pending]")).toBeNull();
      expect(mermaidHost.querySelector('[role="status"]')).not.toBeNull();
    } finally {
      globalThis.IntersectionObserver = OriginalIO;
      await act(async () => {
        mermaidRoot.unmount();
      });
      mermaidHost.remove();
      resetKatexCache();
    }
  });
});

describe("CodeBlock folding, clipboard contract, and streaming protection", () => {
  let host: HTMLDivElement;
  let root: Root;
  let clipboardWrite: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    expect(await preloadGrammar("ts")).toBe(true);
  });

  beforeEach(() => {
    resetHighlightHtmlCache();
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    clipboardWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: clipboardWrite },
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    vi.restoreAllMocks();
  });

  function render(node: ReturnType<typeof createElement>): void {
    act(() => {
      root.render(node);
    });
  }

  it("folds settled collapsible blocks > 20 lines to 8 preview lines, copies full source, and toggles expand/collapse", async () => {
    const fullCode = makeLines(25);
    render(
      createElement(CodeBlock, {
        code: `${fullCode}\n`,
        lang: "ts",
        collapsible: true,
        copyLabel: "Copy",
        copiedLabel: "Copied",
      }),
    );

    const block = host.querySelector(".md-code-block");
    expect(block?.getAttribute("data-code-folded")).toBe("true");
    expect(host.querySelectorAll("pre code .line")).toHaveLength(FOLD_PREVIEW_LINES);
    expect(host.querySelector("pre")?.textContent).not.toContain("const line_25");

    const toggle = host.querySelector<HTMLButtonElement>("[data-code-fold-toggle]");
    expect(toggle).not.toBeNull();
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");
    expect(toggle?.textContent).toContain("25");

    // Clicking copy while folded must copy the complete trimmed source, not the 8-line preview.
    const copyButton = host.querySelector<HTMLButtonElement>("[data-code-block-banner] button");
    expect(copyButton).not.toBeNull();
    await act(async () => {
      copyButton?.click();
      await Promise.resolve();
    });
    expect(clipboardWrite).toHaveBeenCalledTimes(1);
    expect(clipboardWrite).toHaveBeenCalledWith(fullCode);

    // Expanding renders and highlights all 25 lines.
    act(() => {
      toggle?.click();
    });
    expect(block?.getAttribute("data-code-folded")).toBe("false");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelectorAll("pre code .line")).toHaveLength(25);
    expect(host.querySelector("pre")?.textContent).toContain("const line_25");

    // Collapsing again restores the 8-line preview.
    act(() => {
      toggle?.click();
    });
    expect(block?.getAttribute("data-code-folded")).toBe("true");
    expect(host.querySelectorAll("pre code .line")).toHaveLength(FOLD_PREVIEW_LINES);
  });

  it("does not fold blocks at or below FOLD_LINE_THRESHOLD", () => {
    const exactThresholdCode = makeLines(FOLD_LINE_THRESHOLD);
    render(
      createElement(CodeBlock, {
        code: `${exactThresholdCode}\n`,
        lang: "ts",
        collapsible: true,
        copyLabel: "Copy",
        copiedLabel: "Copied",
      }),
    );

    expect(host.querySelector("[data-code-fold-toggle]")).toBeNull();
    expect(host.querySelectorAll("pre code .line")).toHaveLength(FOLD_LINE_THRESHOLD);
  });

  it("keeps streaming long blocks unfolded and preserves expanded state after streaming settles", () => {
    const growingCode = makeLines(25);
    render(
      createElement(CodeBlock, {
        code: `${growingCode}\n`,
        lang: "ts",
        streaming: true,
        collapsible: true,
        copyLabel: "Copy",
        copiedLabel: "Copied",
      }),
    );

    expect(host.querySelector("[data-code-fold-toggle]")).toBeNull();
    expect(host.querySelectorAll("pre code .line")).toHaveLength(25);

    // Transitioning streaming -> false must NOT snap the block shut.
    render(
      createElement(CodeBlock, {
        code: `${growingCode}\n`,
        lang: "ts",
        streaming: false,
        collapsible: true,
        copyLabel: "Copy",
        copiedLabel: "Copied",
      }),
    );

    const block = host.querySelector(".md-code-block");
    expect(block?.getAttribute("data-code-folded")).toBe("false");
    expect(host.querySelectorAll("pre code .line")).toHaveLength(25);

    // User can still collapse manually once settled.
    const toggle = host.querySelector<HTMLButtonElement>("[data-code-fold-toggle]");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
    act(() => {
      toggle?.click();
    });
    expect(block?.getAttribute("data-code-folded")).toBe("true");
    expect(host.querySelectorAll("pre code .line")).toHaveLength(FOLD_PREVIEW_LINES);

    // Resuming streaming on a collapsed block expands it and keeps it expanded once settled again.
    render(
      createElement(CodeBlock, {
        code: `${growingCode}\nconst line_26 = 26;\n`,
        lang: "ts",
        streaming: true,
        collapsible: true,
        copyLabel: "Copy",
        copiedLabel: "Copied",
      }),
    );
    expect(host.querySelectorAll("pre code .line")).toHaveLength(26);
    render(
      createElement(CodeBlock, {
        code: `${growingCode}\nconst line_26 = 26;\n`,
        lang: "ts",
        streaming: false,
        collapsible: true,
        copyLabel: "Copy",
        copiedLabel: "Copied",
      }),
    );
    expect(block?.getAttribute("data-code-folded")).toBe("false");
    expect(host.querySelectorAll("pre code .line")).toHaveLength(26);
  });

  it("renders oversized blocks as plain monospace text without Shiki markup and still copies full text", async () => {
    const oversized = Array.from({ length: MAX_HIGHLIGHT_LINES + 1 }, (_, i) => `l${i}`).join("\n");
    render(
      createElement(CodeBlock, {
        code: `${oversized}\n`,
        lang: "ts",
        copyLabel: "Copy",
        copiedLabel: "Copied",
      }),
    );

    const pre = host.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(pre?.classList.contains("shiki")).toBe(false);
    expect(pre?.textContent).toBe(oversized);

    const copyButton = host.querySelector<HTMLButtonElement>("[data-code-block-banner] button");
    await act(async () => {
      copyButton?.click();
      await Promise.resolve();
    });
    expect(clipboardWrite).toHaveBeenCalledWith(oversized);
  });

  it("enables folding for MarkdownText inside MarkdownDelegateProvider without affecting standalone line-numbered CodeBlock", () => {
    const longCode = makeLines(24);
    render(
      createElement(
        "div",
        null,
        createElement(
          MarkdownDelegateProvider,
          {
            collapsibleCodeBlocks: true,
            expandCodeLabel: (count: number) => `展开全部（共 ${count} 行）`,
            collapseCodeLabel: "收起代码",
          },
          createElement(MarkdownText, {
            text: `\`\`\`ts\n${longCode}\n\`\`\``,
            labels: {
              code: { copyLabel: "Copy", copiedLabel: "Copied" },
              footnotes: "Footnotes",
            },
          }),
        ),
        createElement(CodeBlock, {
          code: `${longCode}\n`,
          lang: "ts",
          lineNumbers: true,
          copyLabel: "Copy",
          copiedLabel: "Copied",
        }),
      ),
    );

    const blocks = host.querySelectorAll(".md-code-block");
    expect(blocks).toHaveLength(2);
    // Markdown fence inside provider is folded with localized label.
    expect(blocks[0]?.getAttribute("data-code-folded")).toBe("true");
    expect(blocks[0]?.querySelector("[data-code-fold-toggle]")?.textContent).toContain(
      "展开全部（共 24 行）",
    );
    // Standalone line-numbered CodeBlock outside provider is not folded.
    expect(blocks[1]?.getAttribute("data-code-folded")).toBeNull();
    expect(blocks[1]?.querySelector("[data-code-fold-toggle]")).toBeNull();
  });
});
