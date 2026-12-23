// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MarkdownText, type MarkdownLabels } from "../src/markdown/MarkdownText.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const LABELS: MarkdownLabels = {
  code: { copyLabel: "Copy", copiedLabel: "Copied" },
  footnotes: "Footnotes",
};

describe("inline-code file mention icon classification", () => {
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

  it("classifies the leading icon from mention.path while preserving the full authored label", async () => {
    await act(async () => {
      root.render(
        createElement(MarkdownText, {
          text: "`src/a.tsx` `src/a.tsx:42` `src/unknown.xyz`",
          labels: LABELS,
          fileMentions: {
            resolve: (value) => {
              if (value === "src/a.tsx") {
                return { path: "src/a.tsx", label: "a.tsx", title: value, open: () => {} };
              }
              if (value === "src/a.tsx:42") {
                return { path: "src/a.tsx", label: "a.tsx", title: value, open: () => {} };
              }
              if (value === "src/unknown.xyz") {
                return {
                  path: "src/unknown.xyz",
                  label: "unknown.xyz",
                  title: value,
                  open: () => {},
                };
              }
              return undefined;
            },
          },
        }),
      );
      await Promise.resolve();
    });

    const buttons = [...host.querySelectorAll("code button")];
    expect(buttons).toHaveLength(3);
    expect(buttons[1]?.textContent).toBe("src/a.tsx:42");
    expect(buttons[1]?.getAttribute("title")).toBe("src/a.tsx:42");
    const plainTsxIcon = buttons[0]?.querySelector("svg")?.innerHTML;
    const lineTsxIcon = buttons[1]?.querySelector("svg")?.innerHTML;
    const unknownIcon = buttons[2]?.querySelector("svg")?.innerHTML;
    expect(lineTsxIcon).toBeDefined();
    expect(lineTsxIcon).toBe(plainTsxIcon);
    expect(lineTsxIcon).not.toBe(unknownIcon);
  });
});
