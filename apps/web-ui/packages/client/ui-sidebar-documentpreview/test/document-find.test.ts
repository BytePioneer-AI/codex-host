// @vitest-environment jsdom
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  clearDocumentFindHighlights,
  collectDomTextMatches,
  FIND_HIGHLIGHT_ACTIVE,
  FIND_HIGHLIGHT_ALL,
  findTextOffsets,
  selectedFindSeed,
  syncDocumentFindHighlights,
} from "../src/client/document-find.ts";
import { DocumentFindBar } from "../src/client/DocumentFindBar.tsx";
import { useDocumentFind } from "../src/client/use-document-find.ts";
import zh from "../src/client/locales/zh.json";
import { type SidebarDocumentPreviewKey } from "../src/client/locales.ts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const t = (key: SidebarDocumentPreviewKey): string => zh[key];

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("document-find pure matching & DOM ranges", () => {
  it("finds case-insensitive and case-sensitive offsets and respects match limits", () => {
    expect(findTextOffsets("Alpha alpha ALPHA", "alpha", false)).toEqual({
      matches: [
        { start: 0, end: 5 },
        { start: 6, end: 11 },
        { start: 12, end: 17 },
      ],
      truncated: false,
    });
    expect(findTextOffsets("Alpha alpha ALPHA", "alpha", true)).toEqual({
      matches: [{ start: 6, end: 11 }],
      truncated: false,
    });
    expect(findTextOffsets("a a a a", "a", false, 2)).toEqual({
      matches: [
        { start: 0, end: 1 },
        { start: 2, end: 3 },
      ],
      truncated: true,
    });
  });

  it("marks the right characters after a dotted capital I", () => {
    const root = document.createElement("div");
    root.innerHTML = "<p>İzmir ve İstanbul, sonra <b>Ankara</b></p>";

    const find = (query: string) =>
      collectDomTextMatches(root, query, false).matches.map((range) => range.toString());
    expect(find("sonra")).toEqual(["sonra"]);
    expect(find("ankara")).toEqual(["Ankara"]);
    expect(find("istanbul")).toEqual(["İstanbul"]);
    expect(find("İSTANBUL")).toEqual(["İstanbul"]);

    // The same letter written as "i" plus a combining dot, as "İ".toLowerCase() returns it.
    expect(find("i\u0307stanbul")).toEqual(["İstanbul"]);
    root.innerHTML = "<p>i\u0307zmir ve i\u0307stanbul, sonra Ankara</p>";
    expect(find("İSTANBUL")).toEqual(["i\u0307stanbul"]);
    expect(find("sonra")).toEqual(["sonra"]);
  });

  it("matches across inline spans, breaks across blocks, and skips aria-hidden nodes", () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <p>Hello <strong>Wor</strong><code>ld</code>!</p>
      <p>Hello</p><p>World</p>
      <span aria-hidden="true">Hello World</span>
    `;
    document.body.appendChild(root);

    const { matches } = collectDomTextMatches(root, "hello world", false);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.toString()).toBe("Hello World");
  });

  it("merges CSS custom highlights across independent document panes without clobbering", () => {
    const mockHighlights = new Map<string, unknown>();
    class FakeHighlight {
      readonly ranges: Range[];
      constructor(...ranges: Range[]) {
        this.ranges = ranges;
      }
    }
    vi.stubGlobal("CSS", { highlights: mockHighlights });
    vi.stubGlobal("Highlight", FakeHighlight);

    const rootA = document.createElement("div");
    rootA.textContent = "alpha beta";
    const rootB = document.createElement("div");
    rootB.textContent = "alpha gamma";
    document.body.append(rootA, rootB);

    const aMatches = collectDomTextMatches(rootA, "alpha", false).matches;
    const bMatches = collectDomTextMatches(rootB, "alpha", false).matches;
    const ownerA = {};
    const ownerB = {};

    syncDocumentFindHighlights(ownerA, aMatches, aMatches[0]);
    syncDocumentFindHighlights(ownerB, bMatches, bMatches[0]);
    expect((mockHighlights.get(FIND_HIGHLIGHT_ALL) as FakeHighlight).ranges).toHaveLength(2);
    expect((mockHighlights.get(FIND_HIGHLIGHT_ACTIVE) as FakeHighlight).ranges).toHaveLength(2);

    clearDocumentFindHighlights(ownerA);
    expect((mockHighlights.get(FIND_HIGHLIGHT_ALL) as FakeHighlight).ranges).toHaveLength(1);

    clearDocumentFindHighlights(ownerB);
    expect(mockHighlights.has(FIND_HIGHLIGHT_ALL)).toBe(false);
    expect(mockHighlights.has(FIND_HIGHLIGHT_ACTIVE)).toBe(false);
  });

  it("extracts a short single-line selection seed from textarea", () => {
    const host = document.createElement("div");
    const textarea = document.createElement("textarea");
    textarea.value = "first line\nsecond token here";
    host.appendChild(textarea);
    document.body.appendChild(host);
    textarea.focus();
    textarea.setSelectionRange(11, 23);
    expect(selectedFindSeed(host)).toBe("second token");
  });
});

describe("useDocumentFind + DocumentFindBar integration", () => {
  function Harness({ isEditing = false }: { readonly isEditing?: boolean }) {
    const previewRef = useRef<HTMLDivElement | null>(null);
    const bodyRef = useRef<HTMLDivElement | null>(null);
    const textareaRef = useRef<HTMLTextAreaElement | null>(null);
    const editText = "First Foo\nSecond foo\nThird FOO";
    const find = useDocumentFind({
      enabled: true,
      isEditing,
      editText,
      contentSignature: "v1",
      docKey: "s1:doc.md",
      previewRef,
      searchRootRef: bodyRef,
      scrollportRef: bodyRef,
      editorTextareaRef: textareaRef,
    });

    return createElement(
      "div",
      { ref: previewRef, tabIndex: -1, "data-test-host": "" },
      createElement(
        "button",
        { type: "button", "data-test-toggle": "", onClick: find.toggleFind },
        "Find",
      ),
      find.open
        ? createElement(DocumentFindBar, {
            query: find.query,
            matchCase: find.matchCase,
            matchCount: find.matchCount,
            activeIndex: find.activeIndex,
            truncated: find.truncated,
            inputRef: find.inputRef,
            onQueryChange: find.setQuery,
            onToggleMatchCase: find.toggleMatchCase,
            onNext: find.nextMatch,
            onPrev: find.prevMatch,
            onClose: find.closeFind,
            t,
          })
        : null,
      isEditing
        ? createElement("textarea", {
            ref: textareaRef,
            defaultValue: editText,
          })
        : createElement(
            "div",
            { ref: bodyRef },
            createElement("p", null, "First Foo"),
            createElement("p", null, "Second foo"),
            createElement("p", null, "Third FOO"),
          ),
    );
  }

  it("opens on Cmd/Ctrl+F when focused inside the document pane, navigates matches, and toggles case", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(createElement(Harness));
    });

    const host = container.querySelector<HTMLElement>("[data-test-host]")!;
    host.focus();

    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", metaKey: true, bubbles: true }),
      );
    });

    const input = container.querySelector<HTMLInputElement>("[data-document-find-input]");
    expect(input).not.toBeNull();

    const setInputValue = (value: string): void => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, value);
      input!.dispatchEvent(new Event("input", { bubbles: true }));
    };

    act(() => {
      setInputValue("foo");
    });

    const countEl = () => container.querySelector("[data-document-find-count]")?.textContent;
    expect(countEl()).toBe("1 / 3");

    act(() => {
      container.querySelector<HTMLButtonElement>("[data-document-find-next]")!.click();
    });
    expect(countEl()).toBe("2 / 3");

    act(() => {
      container.querySelector<HTMLButtonElement>("[data-document-find-case]")!.click();
    });
    expect(countEl()).toBe("1 / 1");

    act(() => {
      input!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector("[data-document-find-bar]")).toBeNull();

    act(() => {
      root.unmount();
    });
  });

  it("selects matching text ranges inside inline edit textarea", () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(createElement(Harness, { isEditing: true }));
    });

    act(() => {
      container.querySelector<HTMLButtonElement>("[data-test-toggle]")!.click();
    });

    const input = container.querySelector<HTMLInputElement>("[data-document-find-input]")!;
    const textarea = container.querySelector<HTMLTextAreaElement>("textarea")!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;

    act(() => {
      setter.call(input, "foo");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("Foo");

    act(() => {
      container.querySelector<HTMLButtonElement>("[data-document-find-next]")!.click();
    });
    expect(textarea.value.slice(textarea.selectionStart, textarea.selectionEnd)).toBe("foo");

    act(() => {
      root.unmount();
    });
  });
});
