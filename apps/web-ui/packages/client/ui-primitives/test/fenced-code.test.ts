// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseFencedCodeBlocks, trimCodeAdjacentNewlines } from "../src/fenced-code.ts";
import { projectUserText } from "../src/user-text.tsx";

describe("fenced-code parser", () => {
  it.each([
    { input: "```\n```", language: "", code: "" },
    { input: "```\nTEST\n```", language: "", code: "TEST" },
    { input: "```ts\na\nb\n```", language: "ts", code: "a\nb" },
    { input: "```\na\n\n```", language: "", code: "a\n" },
    { input: "```\n\n\n```", language: "", code: "\n" },
    { input: "````md\nhas ``` inside\n````", language: "md", code: "has ``` inside" },
    { input: "```sh\r\necho hi\r\n```", language: "sh", code: "echo hi" },
  ])("parses closed fenced block ($input)", ({ input, language, code }) => {
    expect(parseFencedCodeBlocks(input)).toEqual([
      { kind: "code", language, code, start: 0, end: input.length },
    ]);
  });

  it("keeps unclosed fences as plain text and partitions contiguous ranges", () => {
    const unclosed = "before\n```ts\nconst x = 1;";
    expect(parseFencedCodeBlocks(unclosed)).toEqual([
      { kind: "text", text: unclosed, start: 0, end: unclosed.length },
    ]);

    const unclosedLonger = "````md\nintro\n```ts\nconst x = 1;\n```";
    expect(parseFencedCodeBlocks(unclosedLonger)).toEqual([
      { kind: "text", text: "````md\nintro\n", start: 0, end: 13 },
      { kind: "code", language: "ts", code: "const x = 1;", start: 13, end: unclosedLonger.length },
    ]);

    const mixed = "hi\n```\nA\n```\n```\nB\n```\nbye";
    const parts = parseFencedCodeBlocks(mixed);
    expect(parts.map((p) => p.kind)).toEqual(["text", "code", "text", "code", "text"]);
    expect(parts.map((p) => mixed.slice(p.start, p.end)).join("")).toBe(mixed);
    expect(trimCodeAdjacentNewlines("hi\n", false, true)).toBe("hi");
    expect(trimCodeAdjacentNewlines("\nbye", true, false)).toBe("bye");
    expect(trimCodeAdjacentNewlines("\n", true, true)).toBe("");
    expect(trimCodeAdjacentNewlines("\r\n", true, true)).toBe("");
    expect(trimCodeAdjacentNewlines("\n\n", true, true)).toBe("");
    expect(trimCodeAdjacentNewlines("\n\n\n", true, true)).toBe("\n");
  });
});

describe("projectUserText fenced code rendering", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  it("renders recessed code blocks only when fencedCode is enabled and keeps inner tokens literal", () => {
    const text =
      "看下 @src/app.ts\n```ts\nconst url = 'https://example.com'; // /plan @foo/bar.ts\n```\n谢谢";

    act(() => {
      root.render(
        createElement(
          "div",
          null,
          projectUserText(text, [], ["plan"], "skill", undefined, true, [], false),
        ),
      );
    });
    expect(container.querySelector("[data-user-code-block]")).toBeNull();

    act(() => {
      root.render(
        createElement(
          "div",
          null,
          projectUserText(text, [], ["plan"], "skill", undefined, true, [], true),
        ),
      );
    });
    const block = container.querySelector("[data-user-code-block]");
    expect(block).not.toBeNull();
    expect(block?.getAttribute("data-language")).toBe("ts");
    expect(block?.querySelector("code")?.textContent).toBe(
      "const url = 'https://example.com'; // /plan @foo/bar.ts",
    );
    expect(block?.querySelector("a, [data-ref-chip]")).toBeNull();
    // Outside prose keeps its file reference chip.
    expect(container.querySelectorAll("[data-ref-chip='file']").length).toBe(1);
  });

  it("strips delegation footers before splitting fenced code blocks and matches unresolved labels per prose segment", () => {
    const footer =
      "[codexhost delegation] The user mentioned @Codex (Harness `codex`). Use the codexhost-delegation skill to delegate this request to that Harness with `delegate start --harness <id>` through the executable in CODEXHOST_CLI_PATH, instead of doing the task yourself.";

    // Resolved delegation mention after a fenced code block restores the Harness chip and hides the footer.
    const resolved = `\`\`\`ts\nconst x = 1;\n\`\`\`\n请@Codex 看下 @src/app.ts\n\n${footer}`;
    act(() => {
      root.render(
        createElement(
          "div",
          null,
          projectUserText(resolved, [], [], "skill", undefined, true, [], true),
        ),
      );
    });
    expect(container.textContent).not.toContain("[codexhost delegation]");
    expect(container.querySelector("[data-user-code-block] code")?.textContent).toBe(
      "const x = 1;",
    );
    const harnessChips = container.querySelectorAll("[data-ref-chip='harness']");
    expect(harnessChips.length).toBe(1);
    expect(harnessChips[0]?.textContent).toBe("Codex");
    const resolvedFiles = container.querySelectorAll("[data-ref-chip='file']");
    expect(resolvedFiles.length).toBe(1);
    expect(resolvedFiles[0]?.getAttribute("title")).toBe("@src/app.ts");

    // Unresolved footer targets in prose before and after a code block stay literal text, not file chips.
    const ambiguous = `先看@Codex\n\`\`\`ts\nconst x = "@Codex";\n\`\`\`\n再请@Codex 看下 @src/app.ts\n\n${footer}`;
    act(() => {
      root.render(
        createElement(
          "div",
          null,
          projectUserText(ambiguous, [], [], "skill", undefined, true, [], true),
        ),
      );
    });
    expect(container.textContent).not.toContain("[codexhost delegation]");
    const ambiguousBlock = container.querySelector("[data-user-code-block]");
    expect(ambiguousBlock?.querySelector("code")?.textContent).toBe('const x = "@Codex";');
    expect(ambiguousBlock?.querySelector("[data-ref-chip]")).toBeNull();
    const ambiguousFiles = container.querySelectorAll("[data-ref-chip='file']");
    expect(ambiguousFiles.length).toBe(1);
    expect(ambiguousFiles[0]?.getAttribute("title")).toBe("@src/app.ts");

    // Pre-stripped unresolvedLabels suppress false-positive file chips in post-code prose without offset drift.
    const preStripped = "```ts\nconst x = 1;\n```\n请@Codex 看下 @src/app.ts";
    act(() => {
      root.render(
        createElement(
          "div",
          null,
          projectUserText(preStripped, [], [], "skill", undefined, true, ["Codex"], true),
        ),
      );
    });
    expect(container.querySelector("[data-user-code-block] code")?.textContent).toBe(
      "const x = 1;",
    );
    const preStrippedFiles = container.querySelectorAll("[data-ref-chip='file']");
    expect(preStrippedFiles.length).toBe(1);
    expect(preStrippedFiles[0]?.getAttribute("title")).toBe("@src/app.ts");
  });
});
