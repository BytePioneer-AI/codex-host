// @vitest-environment jsdom

import { describe, expect, it } from "vitest";
import { extractMarkdownPlainText, extractMarkdownSearchText } from "../src/markdown/plain-text.ts";

describe("extractMarkdownSearchText", () => {
  it("omits image alt text while preserving the summary projection", () => {
    const markdown = "![needle](https://example.com/image.png) then needle";

    expect(extractMarkdownSearchText(markdown, false)).toBe("then needle");
    expect(extractMarkdownPlainText(markdown)).toBe("needle then needle");
  });

  it("projects settled formulas to the visible KaTeX text", () => {
    expect(extractMarkdownSearchText("before $x+1$ after", false)).toBe("before x+1 after");
    expect(extractMarkdownSearchText("before\n\n$$x+1$$\n\nafter", false)).toBe(
      "before\n\nx+1\n\nafter",
    );
    expect(extractMarkdownSearchText("before\n\n```math\nx+1\n```\n\nafter", false)).toBe(
      "before\n\nx+1\n\nafter",
    );
  });

  it("keeps streaming TeX literal until the settled renderer pass", () => {
    expect(extractMarkdownSearchText("before $x+1$ after", true)).toBe("before $x+1$ after");
    expect(extractMarkdownSearchText("before $x+1$ after", false)).toBe("before x+1 after");
  });

  it("matches rendered formulas for normalized code language names", () => {
    expect(extractMarkdownSearchText("```math!\n\\frac{a}{b}\n```", false)).not.toContain("frac");
  });

  it("keeps streaming citation markers visible without changing summary text", () => {
    const citation = ':codex-file-citation{path="/tmp/a" purpose="needle"}';
    expect(extractMarkdownSearchText(citation, true)).toBe(citation);
    expect(extractMarkdownPlainText(citation)).toBe("/tmp/a");
  });

  it("keeps settled citation markers visible inside links", () => {
    const marker = ':codex-file-citation{path="/tmp/a" purpose="needle"}';
    expect(extractMarkdownSearchText(`[${marker}](https://example.com) needle`, false)).toBe(
      `${marker} needle`,
    );
    expect(extractMarkdownSearchText(marker, false)).toBe("/tmp/a");
  });

  it.each([false, true])(
    "projects referenced footnotes in display order (streaming: %s)",
    (streaming) => {
      const markdown = [
        "body needle[^second] and needle[^first]",
        "",
        "[^first]: first needle",
        "[^unused]: unused needle",
        "[^second]: second needle",
      ].join("\n");

      expect(extractMarkdownSearchText(markdown, streaming)).toBe(
        "body needle and needle\n\nsecond needle\n\nfirst needle",
      );
      expect(extractMarkdownPlainText(markdown)).toContain("unused needle");
    },
  );

  it.each([
    ["body\n\n[^unused]: needle", "body"],
    ["body[^a] again[^a]\n\n[^a]: needle", "body again\n\nneedle"],
    [
      "body[^a]\n\n[^b]: nested needle\n[^a]: first[^b]\n\n    second paragraph",
      "body\n\nfirst\n\nsecond paragraph\n\nnested needle",
    ],
    ["body[^a]\n\n[^a]: first[^b]\n[^b]: second[^a]", "body\n\nfirst\n\nsecond"],
    ["body[^a]\n\n[^a]: first\n[^a]: ignored duplicate", "body\n\nfirst"],
  ])("projects footnote visibility and reference reuse: %s", (markdown, expected) => {
    expect(extractMarkdownSearchText(markdown, false)).toBe(expected);
    expect(extractMarkdownSearchText(markdown, true)).toBe(expected);
  });
});
