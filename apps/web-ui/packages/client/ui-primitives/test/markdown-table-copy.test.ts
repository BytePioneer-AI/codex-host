// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import katex from "katex";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { MarkdownTable, serializeTableForClipboard } from "../src/markdown/MarkdownTable.tsx";

beforeAll(() => {
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
});

describe("serializeTableForClipboard", () => {
  it("serializes alignments, escaped pipes, multiline cells, and clean semantic HTML", () => {
    const table = document.createElement("table");
    table.innerHTML = `
      <thead>
        <tr>
          <th style="text-align: left">PR</th>
          <th style="text-align: center">状态</th>
          <th style="text-align: right">备注</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td style="text-align: left"><code>#2533</code></td>
          <td style="text-align: center">a | b</td>
          <td style="text-align: right">&lt;ok&gt;\nline2</td>
        </tr>
      </tbody>
    `;

    const result = serializeTableForClipboard(table);
    expect(result.text).toBe(
      [
        "| PR | 状态 | 备注 |",
        "| :--- | :---: | ---: |",
        "| #2533 | a \\| b | <ok><br>line2 |",
      ].join("\n"),
    );
    expect(result.html).toBe(
      '<table><thead><tr><th style="text-align:left">PR</th><th style="text-align:center">状态</th><th style="text-align:right">备注</th></tr></thead><tbody><tr><td style="text-align:left">#2533</td><td style="text-align:center">a | b</td><td style="text-align:right">&lt;ok&gt;<br>line2</td></tr></tbody></table>',
    );
  });

  it("serializes KaTeX formulas once using their TeX annotation and escapes pipes", () => {
    const inlineMath = katex.renderToString("x", { displayMode: false, throwOnError: true });
    const pipedMath = katex.renderToString("|y|", { displayMode: false, throwOnError: true });
    const displayMath = katex.renderToString("a + b", { displayMode: true, throwOnError: true });
    const table = document.createElement("table");
    table.innerHTML = `
      <thead>
        <tr><th>Expr</th><th>Value</th></tr>
      </thead>
      <tbody>
        <tr><td>Inline ${inlineMath}</td><td>${pipedMath}</td></tr>
        <tr><td>Display</td><td>${displayMath}</td></tr>
        <tr><td>Literal</td><td>a\\|b</td></tr>
      </tbody>
    `;

    const result = serializeTableForClipboard(table);
    expect(result.text).toBe(
      [
        "| Expr | Value |",
        "| --- | --- |",
        "| Inline $x$ | $\\|y\\|$ |",
        "| Display | $$a + b$$ |",
        "| Literal | a\\\\\\|b |",
      ].join("\n"),
    );
    expect(result.html).toBe(
      "<table><thead><tr><th>Expr</th><th>Value</th></tr></thead><tbody><tr><td>Inline $x$</td><td>$|y|$</td></tr><tr><td>Display</td><td>$$a + b$$</td></tr><tr><td>Literal</td><td>a\\|b</td></tr></tbody></table>",
    );
  });

  it("preserves rendered <br> elements as line breaks while keeping literal <code>&lt;br&gt;</code>", () => {
    const table = document.createElement("table");
    table.innerHTML = `
      <thead>
        <tr><th>Multi</th><th>Code</th></tr>
      </thead>
      <tbody>
        <tr><td>line1<br>line2<br>line3</td><td><code>&lt;br&gt;</code></td></tr>
      </tbody>
    `;

    const result = serializeTableForClipboard(table);
    expect(result.text).toBe(
      ["| Multi | Code |", "| --- | --- |", "| line1<br>line2<br>line3 | <br> |"].join("\n"),
    );
    expect(result.html).toBe(
      "<table><thead><tr><th>Multi</th><th>Code</th></tr></thead><tbody><tr><td>line1<br>line2<br>line3</td><td>&lt;br&gt;</td></tr></tbody></table>",
    );
  });
});

describe("MarkdownTable copy button", () => {
  let container: HTMLDivElement | null = null;
  let root: ReturnType<typeof createRoot> | null = null;

  afterEach(() => {
    if (root !== null) {
      act(() => root!.unmount());
      root = null;
    }
    container?.remove();
    container = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("writes rich HTML + Markdown clipboard payload on click and resets copied state", async () => {
    vi.useFakeTimers();
    const fakeClipboardWrite = vi.fn(async (_items: unknown[]) => undefined);
    const FakeClipboardItem = vi.fn(function (
      this: Record<string, unknown>,
      data: Record<string, Blob>,
    ) {
      this.data = data;
    });
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { write: fakeClipboardWrite, writeText: vi.fn(async () => undefined) },
    });
    vi.stubGlobal("ClipboardItem", FakeClipboardItem);

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        createElement(
          MarkdownTable,
          { wide: false, copyLabel: "复制", copiedLabel: "已复制" },
          createElement(
            "table",
            null,
            createElement(
              "thead",
              null,
              createElement(
                "tr",
                null,
                createElement("th", null, "Col A"),
                createElement("th", null, "Col B"),
              ),
            ),
            createElement(
              "tbody",
              null,
              createElement(
                "tr",
                null,
                createElement("td", null, "1"),
                createElement("td", null, "2"),
              ),
            ),
          ),
        ),
      );
    });

    const button = container.querySelector<HTMLButtonElement>('button[aria-label="复制"]');
    expect(button).not.toBeNull();

    await act(async () => {
      button!.click();
      await Promise.resolve();
    });

    expect(fakeClipboardWrite).toHaveBeenCalledTimes(1);
    expect(FakeClipboardItem).toHaveBeenCalledTimes(1);
    const payload = FakeClipboardItem.mock.calls[0]![0] as Record<string, Blob>;
    expect(await payload["text/plain"]!.text()).toBe("| Col A | Col B |\n| --- | --- |\n| 1 | 2 |");
    expect(await payload["text/html"]!.text()).toBe(
      "<table><thead><tr><th>Col A</th><th>Col B</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>",
    );
    expect(button!.getAttribute("data-copied")).toBe("true");
    expect(button!.getAttribute("aria-label")).toBe("已复制");

    act(() => {
      vi.advanceTimersByTime(1700);
    });
    expect(button!.getAttribute("data-copied")).toBeNull();
    expect(button!.getAttribute("aria-label")).toBe("复制");
  });

  it("falls back to writeText when ClipboardItem is unavailable and preserves .md-table-wide > table", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    vi.stubGlobal("ClipboardItem", undefined);

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    act(() => {
      root!.render(
        createElement(
          MarkdownTable,
          { wide: true, copyLabel: "Copy", copiedLabel: "Copied" },
          createElement(
            "table",
            null,
            createElement(
              "thead",
              null,
              createElement(
                "tr",
                null,
                createElement("th", null, "A"),
                createElement("th", null, "B"),
                createElement("th", null, "C"),
                createElement("th", null, "D"),
              ),
            ),
            createElement(
              "tbody",
              null,
              createElement(
                "tr",
                null,
                createElement("td", null, "1"),
                createElement("td", null, "2"),
                createElement("td", null, "3"),
                createElement("td", null, "4"),
              ),
            ),
          ),
        ),
      );
    });

    const wideScroll = container.querySelector(".md-table-wide");
    expect(wideScroll?.firstElementChild?.tagName).toBe("TABLE");

    const button = container.querySelector<HTMLButtonElement>('button[aria-label="Copy"]');
    await act(async () => {
      button!.click();
      await Promise.resolve();
    });

    expect(writeText).toHaveBeenCalledWith(
      "| A | B | C | D |\n| --- | --- | --- | --- |\n| 1 | 2 | 3 | 4 |",
    );
  });
});
