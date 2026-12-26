// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { MarkdownText, type MarkdownLabels } from "../src/markdown/MarkdownText.tsx";
import { serializeTableForClipboard } from "../src/markdown/MarkdownTable.tsx";
import { extractMarkdownPlainText } from "../src/markdown/plain-text.ts";

const LABELS: MarkdownLabels = {
  code: { copyLabel: "Copy", copiedLabel: "Copied" },
  footnotes: "Footnotes",
};

beforeAll(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});

describe("Markdown <br> rendering and XSS boundary", () => {
  let container: HTMLDivElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;

  function renderMarkdown(text: string, options?: { streaming?: boolean; breaks?: boolean }) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    act(() => {
      root!.render(
        createElement(MarkdownText, {
          text,
          labels: LABELS,
          streaming: options?.streaming ?? false,
          breaks: options?.breaks ?? true,
        }),
      );
    });
    return container;
  }

  afterEach(() => {
    if (root !== null) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
  });

  it.each([false, true])(
    "renders <br>, <br/>, <br />, <BR>, and spaced <br   /> inside GFM table cells (streaming=%s)",
    (streaming) => {
      const md = [
        "| Col A | Col B |",
        "| --- | --- |",
        "| line1<br>line2 | a<br/>b<br />c<BR>d<br   />e |",
      ].join("\n");
      const host = renderMarkdown(md, { streaming });
      const cells = host.querySelectorAll("tbody td");
      expect(cells).toHaveLength(2);

      const cellA = cells[0]!;
      expect(cellA.querySelectorAll("br")).toHaveLength(1);
      expect(cellA.innerHTML).toBe("line1<br>line2");

      const cellB = cells[1]!;
      expect(cellB.querySelectorAll("br")).toHaveLength(4);
      expect(cellB.innerHTML).toBe("a<br>b<br>c<br>d<br>e");

      const table = host.querySelector("table")!;
      const copied = serializeTableForClipboard(table);
      expect(copied.text).toBe(
        ["| Col A | Col B |", "| --- | --- |", "| line1<br>line2 | a<br>b<br>c<br>d<br>e |"].join(
          "\n",
        ),
      );
      expect(copied.html).toBe(
        "<table><thead><tr><th>Col A</th><th>Col B</th></tr></thead><tbody><tr><td>line1<br>line2</td><td>a<br>b<br>c<br>d<br>e</td></tr></tbody></table>",
      );
    },
  );

  it("renders exact <br> variants in paragraphs, formatting, and list items", () => {
    const md = ["Hello<br>World", "", "- item1<br />item2 **bold1<BR>bold2**"].join("\n");
    const host = renderMarkdown(md);
    const p = host.querySelector("p")!;
    expect(p.querySelectorAll("br")).toHaveLength(1);
    expect(p.innerHTML).toBe("Hello<br>World");

    const li = host.querySelector("li")!;
    expect(li.querySelectorAll("br")).toHaveLength(2);
    expect(li.querySelector("strong")?.innerHTML).toBe("bold1<br>bold2");
  });

  it("keeps <br> literal inside inline code, fenced code blocks, backslash escapes, and HTML entities", () => {
    const md = [
      "| Case | Value |",
      "| --- | --- |",
      "| inline | `<br>` `<br/>` `<BR>` |",
      "| escaped | \\<br> &lt;br&gt; |",
      "",
      "```html",
      "line1<br>line2",
      "```",
    ].join("\n");
    const host = renderMarkdown(md);
    const tbody = host.querySelector("tbody")!;
    expect(tbody.querySelectorAll("br")).toHaveLength(0);

    const inlineCodes = tbody.querySelectorAll("code");
    expect(Array.from(inlineCodes).map((el) => el.textContent)).toEqual(["<br>", "<br/>", "<BR>"]);

    const escapedCell = tbody.querySelectorAll("tr")[1]!.querySelectorAll("td")[1]!;
    expect(escapedCell.textContent).toBe("<br> <br>");

    const codeBlock = host.querySelector("pre, [data-code-block], code:not(td code)");
    expect(codeBlock).not.toBeNull();
    expect(host.querySelectorAll("br")).toHaveLength(0);
    expect(host.textContent).toContain("line1<br>line2");
  });

  it("keeps non-<br> raw HTML and attributed <br> tags as literal text without parsing HTML", () => {
    const md = [
      "| Payload |",
      "| --- |",
      "| <script>alert(1)</script> |",
      "| <b>bold</b> |",
      "| <img src=x onerror=alert(1)> |",
      '| <br onclick="alert(1)"> |',
      '| <br class="x"> |',
      "| </br> |",
    ].join("\n");
    const host = renderMarkdown(md);

    expect(host.querySelectorAll("script, b, img, br")).toHaveLength(0);
    const cells = Array.from(host.querySelectorAll("tbody td")).map((td) => td.textContent);
    expect(cells).toEqual([
      "<script>alert(1)</script>",
      "<b>bold</b>",
      "<img src=x onerror=alert(1)>",
      '<br onclick="alert(1)">',
      '<br class="x">',
      "</br>",
    ]);
  });

  it("projects <br> as breaks in plain-text extraction while keeping code and other HTML literal", () => {
    const tableMd = [
      "| A | B |",
      "| --- | --- |",
      "| line1<br>line2 | a<br/>b<br />c<BR>d |",
      "| `<br>` | <b>raw</b> |",
    ].join("\n");
    expect(extractMarkdownPlainText(tableMd)).toBe(
      ["A\tB", "line1 line2\ta b c d", "<br>\t<b>raw</b>"].join("\n"),
    );
    expect(extractMarkdownPlainText("Hello<br>World")).toBe("Hello World");
    expect(extractMarkdownPlainText("line1\n\n<br />\n\nline2")).toBe("line1\n\nline2");
    expect(extractMarkdownPlainText("```\n<br>\n```")).toBe("<br>");
    expect(extractMarkdownPlainText('<br onclick="alert(1)">')).toBe('<br onclick="alert(1)">');
  });
});
