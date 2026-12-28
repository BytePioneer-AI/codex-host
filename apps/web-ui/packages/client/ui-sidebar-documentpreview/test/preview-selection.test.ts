import { describe, expect, it, vi } from "vitest";
import { JSDOM } from "jsdom";
import {
  PREVIEW_QUOTE_ASK_EVENT,
  compactPreviewFilePath,
  deliverPreviewSelection,
  formatLineRangeLabel,
  formatPreviewAnnotationDraft,
  formatPreviewLocation,
  resolvePreviewSelectionLineRange,
  type PreviewQuoteAskDetail,
} from "../src/client/preview-selection.ts";

describe("TextPreview native selection formatting and delivery", () => {
  it("keeps relative paths concise and strips absolute directory prefixes into compact locations", () => {
    expect(compactPreviewFilePath("AGENTS.md")).toBe("AGENTS.md");
    expect(compactPreviewFilePath("src/client/TextPreview.tsx")).toBe("src/client/TextPreview.tsx");
    expect(compactPreviewFilePath("/Users/dev/project/AGENTS.md")).toBe("AGENTS.md");
    expect(compactPreviewFilePath("C:\\repo\\docs\\README.md")).toBe("README.md");

    expect(formatLineRangeLabel(5, 5)).toBe("L5");
    expect(formatLineRangeLabel(5, 14)).toBe("L5-L14");
    expect(
      formatPreviewLocation("/Users/dev/project/AGENTS.md", { startLine: 5, endLine: 14 }),
    ).toBe("AGENTS.md:L5-L14");
    expect(formatPreviewLocation("src/app.ts", { startLine: 9, endLine: 9 })).toBe("src/app.ts:L9");
    expect(formatPreviewLocation("/Users/dev/project/AGENTS.md")).toBe("AGENTS.md");
  });

  it("formats native SelectionAnnotationDraft with compact file location and optional comment", () => {
    expect(
      formatPreviewAnnotationDraft({
        text: "  const ok = true;\n  return ok;  ",
        filePath: "/Users/dev/project/AGENTS.md",
        range: { startLine: 5, endLine: 14 },
      }),
    ).toEqual({
      text: "AGENTS.md:L5-L14\nconst ok = true;\n  return ok;",
    });

    expect(
      formatPreviewAnnotationDraft({
        text: "const ok = true;",
        filePath: "AGENTS.md",
        range: { startLine: 5, endLine: 14 },
        annotation: "  Reuse the native SelectionActions primitive  ",
      }),
    ).toEqual({
      text: "AGENTS.md:L5-L14\nconst ok = true;",
      annotation: "Reuse the native SelectionActions primitive",
    });

    expect(
      formatPreviewAnnotationDraft({
        text: "const ok = true;",
        filePath: "AGENTS.md",
        annotation: "   ",
      }),
    ).toEqual({
      text: "AGENTS.md\nconst ok = true;",
    });
  });

  it("resolves 1-based line ranges for TextBody/CodeBody, handles inter-line newlines, and omits line numbers for Markdown or ambiguous selections", () => {
    const dom = new JSDOM(
      `<!doctype html><div id="plain">
        <div data-textpreview-line="5">alpha</div>
        <div data-textpreview-line="6">beta</div>
        <div data-textpreview-line="7">gamma</div>
      </div>
      <div id="code" data-code-preview><pre><code><span class="line">one</span>\n<span class="line">two</span>\n<span class="line">three</span></code></pre></div>
      <div id="markdown" data-document-markdown><p>Rendered paragraph</p><pre><code><span class="line">fenced line 1</span>\n<span class="line">fenced line 2</span></code></pre></div>
      <div id="fallback"></div>`,
    );
    const { document } = dom.window;

    const plainContainer = document.getElementById("plain")!;
    const plainRange = document.createRange();
    plainRange.setStart(plainContainer.children[0]!.firstChild!, 0);
    plainRange.setEnd(plainContainer.children[2]!.firstChild!, 3);
    expect(
      resolvePreviewSelectionLineRange(plainContainer, plainRange, "alpha\nbeta\ngam"),
    ).toEqual({
      startLine: 5,
      endLine: 7,
    });

    const codeContainer = document.getElementById("code")!;
    const codeLines = codeContainer.querySelectorAll(".line");
    const codeRange = document.createRange();
    codeRange.setStart(codeLines[1]!.firstChild!, 0);
    codeRange.setEnd(codeLines[2]!.firstChild!, 5);
    expect(resolvePreviewSelectionLineRange(codeContainer, codeRange, "two\nthree")).toEqual({
      startLine: 2,
      endLine: 3,
    });

    // Cross-line selection ending on the inter-line "\n" text node after line 2 must not collapse to line 1.
    const codeEl = codeContainer.querySelector("code")!;
    const newlineAfterTwo = codeEl.childNodes[3]!;
    expect(newlineAfterTwo.nodeValue).toBe("\n");
    const trailingNewlineRange = document.createRange();
    trailingNewlineRange.setStart(codeLines[0]!.firstChild!, 0);
    trailingNewlineRange.setEnd(newlineAfterTwo, 1);
    expect(
      resolvePreviewSelectionLineRange(codeContainer, trailingNewlineRange, "one\ntwo\n"),
    ).toEqual({
      startLine: 1,
      endLine: 2,
    });

    // Rendered Markdown (including fenced code blocks inside MarkdownBody) omits line numbers.
    const mdContainer = document.getElementById("markdown")!;
    const mdFenceLines = mdContainer.querySelectorAll(".line");
    const mdFenceRange = document.createRange();
    mdFenceRange.setStart(mdFenceLines[0]!.firstChild!, 0);
    mdFenceRange.setEnd(mdFenceLines[1]!.firstChild!, 13);
    expect(
      resolvePreviewSelectionLineRange(
        mdContainer,
        mdFenceRange,
        "fenced line 1\nfenced line 2",
        "# Heading\n\n```ts\nfenced line 1\nfenced line 2\n```\n",
      ),
    ).toBeUndefined();

    // Unique fallback match resolves 1-based lines, while duplicate occurrences omit line numbers.
    const fallbackContainer = document.getElementById("fallback")!;
    expect(
      resolvePreviewSelectionLineRange(
        fallbackContainer,
        null,
        "second line\nthird line",
        "first line\nsecond line\nthird line\nfourth line",
      ),
    ).toEqual({
      startLine: 2,
      endLine: 3,
    });

    expect(
      resolvePreviewSelectionLineRange(
        fallbackContainer,
        null,
        "repeated line",
        "repeated line\nunique line\nrepeated line",
      ),
    ).toBeUndefined();
  });

  it("routes file quotes and notes to the owning panel without falling through on rejection or navigation", () => {
    const add = vi.fn(() => true);
    const addResponseAnnotation = vi.fn();
    const dispatchEvent = vi.fn(() => false);
    let room: string | null | undefined = "review";
    const params = {
      filePath: "src/payment.ts",
      range: { startLine: 7, endLine: 8 },
      inputActions: { addResponseAnnotation },
      dispatchEvent,
      destination: {
        owner: room,
        sessionId: "member",
        composer: { getSnapshot: () => room, subscribe: () => () => {}, add },
      },
    };
    const draft = {
      text: "  const key = id;  ",
      anchor: { answerKey: "preview-document", start: 0, end: 15 },
    };
    expect(deliverPreviewSelection({ ...params, draft })).toBe(true);
    expect(
      deliverPreviewSelection({ ...params, draft: { ...draft, annotation: "  retry? " } }),
    ).toBe(true);
    const text = "src/payment.ts:L7-L8\nconst key = id;";
    expect(add.mock.calls).toEqual([
      ["review", "member", { text }],
      ["review", "member", { text, annotation: "retry?" }],
    ]);
    add.mockReturnValue(false);
    expect(deliverPreviewSelection({ ...params, draft })).toBe(false);
    room = "release";
    expect(deliverPreviewSelection({ ...params, draft })).toBe(false);
    room = null;
    expect(deliverPreviewSelection({ ...params, draft })).toBe(false);
    room = undefined;
    expect(
      deliverPreviewSelection({
        ...params,
        draft,
        destination: { ...params.destination, owner: undefined },
      }),
    ).toBe(false);
    expect(add).toHaveBeenCalledTimes(3);
    expect(dispatchEvent).not.toHaveBeenCalled();
    expect(addResponseAnnotation).not.toHaveBeenCalled();

    // The same retained file tab can be used in a regular conversation again.
    room = null;
    expect(
      deliverPreviewSelection({
        ...params,
        draft,
        destination: { ...params.destination, owner: null },
      }),
    ).toBe(true);
    expect(dispatchEvent).toHaveBeenCalledOnce();
    expect(addResponseAnnotation).not.toHaveBeenCalled();
  });

  it("hands off to fullscreen floating chat when preview-quote-ask is defaultPrevented", () => {
    const addResponseAnnotation = vi.fn(() => "response-annotation-1");
    let capturedDetail: PreviewQuoteAskDetail | undefined;

    const handled = deliverPreviewSelection({
      draft: {
        text: "const ok = true;",
        annotation: "Check edge case",
      },
      filePath: "/Users/dev/project/AGENTS.md",
      range: { startLine: 5, endLine: 14 },
      dispatchEvent: (event) => {
        expect(event.type).toBe(PREVIEW_QUOTE_ASK_EVENT);
        expect(event.cancelable).toBe(true);
        capturedDetail = event.detail;
        event.preventDefault();
        return false;
      },
      inputActions: { addResponseAnnotation },
    });

    expect(handled).toBe(true);
    expect(capturedDetail).toEqual({
      text: "const ok = true;",
      filePath: "AGENTS.md",
      startLine: 5,
      endLine: 14,
      annotation: "Check edge case",
      action: "ask",
    });
    expect(addResponseAnnotation).not.toHaveBeenCalled();
  });

  it("falls back to native addResponseAnnotation with focus='end' in regular non-fullscreen mode", () => {
    const addResponseAnnotation = vi.fn(() => "response-annotation-1");

    const ok = deliverPreviewSelection({
      draft: {
        text: "const ok = true;",
        annotation: "Clarify rule",
        anchor: { answerKey: "preview-document", start: 0, end: 16 },
      },
      filePath: "/Users/dev/project/AGENTS.md",
      range: { startLine: 5, endLine: 14 },
      dispatchEvent: () => true,
      inputActions: { addResponseAnnotation },
    });

    expect(ok).toBe(true);
    expect(addResponseAnnotation).toHaveBeenCalledTimes(1);
    expect(addResponseAnnotation).toHaveBeenCalledWith(
      {
        text: "AGENTS.md:L5-L14\nconst ok = true;",
        annotation: "Clarify rule",
      },
      { focus: "end" },
    );

    const quoteOnlyOk = deliverPreviewSelection({
      draft: { text: "return 42;" },
      filePath: "src/math.ts",
      range: { startLine: 10, endLine: 10 },
      dispatchEvent: () => true,
      inputActions: { addResponseAnnotation },
    });

    expect(quoteOnlyOk).toBe(true);
    expect(addResponseAnnotation).toHaveBeenLastCalledWith(
      { text: "src/math.ts:L10\nreturn 42;" },
      { focus: "end" },
    );
  });

  it("returns false when neither fullscreen floating chat nor composer inputActions accept the draft", () => {
    expect(
      deliverPreviewSelection({
        draft: { text: "const x = 1;" },
        filePath: "AGENTS.md",
        dispatchEvent: () => true,
        inputActions: undefined,
      }),
    ).toBe(false);

    expect(
      deliverPreviewSelection({
        draft: { text: "const x = 1;" },
        filePath: "AGENTS.md",
        dispatchEvent: () => true,
        inputActions: { addResponseAnnotation: () => undefined },
      }),
    ).toBe(false);

    expect(
      deliverPreviewSelection({
        draft: { text: "   " },
        filePath: "AGENTS.md",
        dispatchEvent: () => true,
        inputActions: { addResponseAnnotation: () => "id-1" },
      }),
    ).toBe(false);
  });
});
