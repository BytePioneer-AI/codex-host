// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Root as MdastRoot } from "mdast";
import { parseGfm, parseGfmWithMath } from "../src/markdown/parse.ts";
import { extractMarkdownPlainText } from "../src/markdown/plain-text.ts";
import { MarkdownText, type MarkdownLabels } from "../src/markdown/MarkdownText.tsx";

const START = "\uE200";
const DELIMITER = "\uE202";
const STOP = "\uE201";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LABELS: MarkdownLabels = {
  code: {
    copyLabel: "Copy",
    copiedLabel: "Copied",
    toolbarLabels: { codeLabel: "Code", wrapLabel: "Wrap", unwrapLabel: "Unwrap" },
  },
  footnotes: "Footnotes",
};

function firstChildOf(markdown: string): MdastRoot["children"][number] | undefined {
  const root: MdastRoot = parseGfmWithMath(markdown);
  const paragraph = root.children[0];
  if (paragraph?.type !== "paragraph") return undefined;
  return paragraph.children[0];
}

describe("web-citation marker grammar", () => {
  it("parses a single-source marker with its ref id", () => {
    expect(firstChildOf(`${START}cite${DELIMITER}turn0search2${STOP}`)).toMatchObject({
      type: "codexWebCitation",
      refs: ["turn0search2"],
    });
  });

  it("parses a multi-source marker and drops a trailing line locator", () => {
    expect(
      firstChildOf(`${START}cite${DELIMITER}turn0search0${DELIMITER}turn0search1${STOP}`),
    ).toMatchObject({
      type: "codexWebCitation",
      refs: ["turn0search0", "turn0search1"],
    });
    expect(firstChildOf(`${START}cite${DELIMITER}block5${DELIMITER}L8-L13${STOP}`)).toMatchObject({
      type: "codexWebCitation",
      refs: ["block5"],
    });
  });

  it("leaves unterminated, family-less, and malformed fragments as plain text", () => {
    for (const input of [
      `${START}cite${DELIMITER}turn0search2`,
      `${START}cite${STOP}`,
      `${START}cite${DELIMITER}turn0 search2${STOP}`,
      `${START}browse${DELIMITER}turn0search2${STOP}`,
    ]) {
      expect(firstChildOf(input)).toMatchObject({ type: "text", value: input });
    }
  });

  it("leaves markers inside inline code literal", () => {
    const root: MdastRoot = parseGfm(`\`${START}cite${DELIMITER}turn0search2${STOP}\``);
    const paragraph = root.children[0];
    expect(paragraph?.type).toBe("paragraph");
    expect((paragraph as { children: { type: string }[] }).children[0]?.type).toBe("inlineCode");
  });

  it("projects a marker as nothing in the plain-text projection", () => {
    expect(extractMarkdownPlainText(`see ${START}cite${DELIMITER}turn0search2${STOP} here`)).toBe(
      "see here",
    );
  });
});

describe("web-citation marker rendering", () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
  });

  it("renders a marker as nothing instead of raw private-use text", () => {
    act(() => {
      root.render(
        createElement(MarkdownText, {
          text: `Answer ${START}cite${DELIMITER}turn0search2${STOP} continues.`,
          labels: LABELS,
        }),
      );
    });
    expect(host.textContent).toContain("Answer");
    expect(host.textContent).toContain("continues.");
    expect(host.textContent).not.toContain("\uE200");
    expect(host.textContent).not.toContain("turn0search2");
  });

  it("renders the streaming arm the same way", () => {
    act(() => {
      root.render(
        createElement(MarkdownText, {
          text: `A ${START}cite${DELIMITER}turn0search0${DELIMITER}turn0search1${STOP} B`,
          labels: LABELS,
          streaming: true,
        }),
      );
    });
    expect(host.textContent).not.toContain("cite");
    expect(host.textContent).not.toContain("\uE200");
    expect(host.textContent).not.toContain("turn0search0");
  });

  it("still parses markers in the streaming grammar", () => {
    const root2: MdastRoot = parseGfm(`A ${START}cite${DELIMITER}turn0search2${STOP} B`);
    const paragraph = root2.children[0];
    expect((paragraph as { children: { type: string }[] }).children[0]?.type).toBe(
      "codexWebCitation",
    );
  });
});
