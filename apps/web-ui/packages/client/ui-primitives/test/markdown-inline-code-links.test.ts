// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownDelegateProvider } from "../src/markdown/MarkdownDelegate.tsx";
import { MarkdownText, type MarkdownLabels } from "../src/markdown/MarkdownText.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LABELS: MarkdownLabels = {
  code: {
    copyLabel: "Copy",
    copiedLabel: "Copied",
    toolbarLabels: { codeLabel: "Code", wrapLabel: "Wrap", unwrapLabel: "Unwrap" },
  },
  footnotes: "Footnotes",
};

describe("inline-code markdown links", () => {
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

  it("renders a single-code file link inside <code> with keyboard and click activation", () => {
    const openFile = vi.fn();
    const path = "/Users/example/worktrees/codexhost-group-07e8a17b-74f5-4c53-9447-a7fd93e50ed6";
    act(() => {
      root.render(
        createElement(
          MarkdownDelegateProvider,
          { openFile },
          createElement(MarkdownText, {
            text: `[\`${path}\`](file://${path})`,
            labels: LABELS,
          }),
        ),
      );
    });

    const code = host.querySelector("code");
    const opener = code?.querySelector<HTMLElement>('[role="button"]');
    expect(code).not.toBeNull();
    expect(opener).not.toBeNull();
    expect(opener?.querySelector("svg")).not.toBeNull();
    expect(code?.textContent).toBe(path);

    act(() => {
      opener?.click();
      opener?.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      opener?.dispatchEvent(
        new KeyboardEvent("keydown", { key: " ", metaKey: true, bubbles: true }),
      );
    });

    expect(openFile).toHaveBeenNthCalledWith(1, path, {});
    expect(openFile).toHaveBeenNthCalledWith(2, path, {});
    expect(openFile).toHaveBeenNthCalledWith(3, path, { external: true });
  });

  it("renders single-code HTTP and reference links inside <code>", () => {
    act(() => {
      root.render(
        createElement(MarkdownText, {
          text: "[`renderLinkNode()`](https://example.com/api) and [`notes.md`][doc]\n\n[doc]: https://example.com/notes",
          labels: LABELS,
        }),
      );
    });

    const codes = Array.from(host.querySelectorAll("code"));
    expect(codes).toHaveLength(2);
    expect(codes[0]?.querySelector("a")?.getAttribute("href")).toBe("https://example.com/api");
    expect(codes[0]?.textContent).toBe("renderLinkNode()");
    expect(codes[1]?.querySelector("a")?.getAttribute("href")).toBe("https://example.com/notes");
    expect(codes[1]?.textContent).toBe("notes.md");
  });
});
