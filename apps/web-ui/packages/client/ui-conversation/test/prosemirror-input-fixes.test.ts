// @vitest-environment jsdom
import { AllSelection, EditorState, Selection, TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { describe, expect, it } from "vitest";
import { detectTrigger } from "../../ui-input-trigger/src/core/detect.ts";
import {
  parseMarkdownToDoc,
  serializeDocToMarkdown,
  serializeSliceToText,
} from "../src/client/input/editor/markdown-codec.ts";
import { projectComposer } from "../src/client/input/editor/projection.ts";
import { DraftEditorRuntime } from "../src/client/input/editor/runtime.ts";
import { composerSchema as schema } from "../src/client/input/editor/schema.ts";
import {
  $replaceDetectSpanWithNodes,
  $replaceDetectSpanWithText,
} from "../src/client/input/editor/span-map.ts";

function createRuntime() {
  const runtime = new DraftEditorRuntime({
    onUpdate: () => {},
    openReference: () => false,
    activeClaimToken: () => null,
    lexicon: () => new Map(),
    resolveLexicon: () => undefined,
    pasteMarkdownMode: () => "rendered",
  });
  const root = document.createElement("div");
  document.body.append(root);
  runtime.setRootElement(root);
  return {
    runtime,
    root,
    dispose: () => {
      runtime.dispose();
      root.remove();
    },
  };
}

function selectAll(runtime: DraftEditorRuntime) {
  const view = (runtime as unknown as { view: EditorView }).view;
  view.dispatch(view.state.tr.setSelection(new AllSelection(view.state.doc)));
  runtime.flush();
}

const fileRef = {
  source: "file",
  ref: "src/a.ts",
  label: "a.ts",
  appearance: "file" as const,
  clipboardText: "@src/a.ts",
};

describe("pasted Markdown blocks can be followed by a paragraph", () => {
  it.each([
    ["```ts\nconst x = 1;\n```", "```ts\nconst x = 1;\n```\n\n说明"],
    ["> quote", "> quote\n\n说明"],
    ["- item", "- item\n\n说明"],
    ["# Title", "# Title\n\n说明"],
    ["---", "---\n\n说明"],
  ])("leaves a trailing paragraph after pasting %s", (source, expected) => {
    const { runtime, root, dispose } = createRuntime();
    try {
      runtime.paste(source);
      expect(root.lastElementChild?.tagName).toBe("P");
      runtime.insertAsyncText(runtime.caretSpan(), "说明");
      expect(runtime.projection.clipboardText).toBe(expected);
    } finally {
      dispose();
    }
  });

  it("exits a trailing block into a new paragraph with ArrowDown", () => {
    const { runtime, root, dispose } = createRuntime();
    try {
      runtime.bindGestures({ keydown: () => false, paste: () => false });
      const view = (runtime as unknown as { view: EditorView }).view;
      const doc = parseMarkdownToDoc(schema, "```ts\nx\n```");
      view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content));
      view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)));
      runtime.flush();
      root.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }),
      );
      runtime.insertAsyncText(runtime.caretSpan(), "说明");
      expect(runtime.projection.clipboardText).toBe("```ts\nx\n```\n\n说明");
    } finally {
      dispose();
    }
  });
});

describe("trigger detection honors code blocks and inline code", () => {
  it("suppresses triggers inside a pasted code block", () => {
    const { runtime, dispose } = createRuntime();
    try {
      runtime.paste("```ts\n@x #y /z\n```");
      const detect = runtime.detectText;
      for (const [token, end] of [
        ["@x", 2],
        ["#y", 2],
        ["/z", 2],
      ] as const) {
        const start = detect.indexOf(token);
        expect(start).toBeGreaterThanOrEqual(0);
        expect(detectTrigger(detect, start + end, { tier: "plain" })).toBeNull();
      }
    } finally {
      dispose();
    }
  });

  it("suppresses triggers inside inline code and keeps triggers after it live", () => {
    const { runtime, dispose } = createRuntime();
    try {
      runtime.paste("use `@x` now");
      const detect = runtime.detectText;
      const at = detect.indexOf("@x");
      expect(detectTrigger(detect, at + 2, { tier: "plain" })).toBeNull();
      runtime.insertAsyncText(runtime.caretSpan(), " @file");
      const next = runtime.detectText;
      const caret = runtime.projection.caret!;
      expect(detectTrigger(next, caret, { tier: "plain" })?.trigger).toBe("@");
    } finally {
      dispose();
    }
  });

  it("keeps triggers live below a four-backtick code block containing a literal fence", () => {
    for (const trigger of ["@file", "#tag", "/plan"] as const) {
      const { runtime, dispose } = createRuntime();
      try {
        runtime.paste("````md\n```\n````");
        runtime.insertAsyncText(runtime.caretSpan(), trigger);
        const detect = runtime.detectText;
        const caret = runtime.projection.caret!;
        expect(detectTrigger(detect, caret, { tier: "plain" })?.trigger).toBe(
          trigger.charAt(0) as "@" | "#" | "/",
        );
      } finally {
        dispose();
      }
    }
  });

  it("inserts a chip inside a code block as plain text without splitting the block", () => {
    const { runtime, root, dispose } = createRuntime();
    try {
      runtime.paste("```ts\nconst x = 1;\n```");
      const detect = runtime.detectText;
      const insertAt = detect.indexOf("const x = 1;") + "const x = 1;".length;
      runtime.replaceText({ start: insertAt, end: insertAt }, " @file");
      const withTrigger = runtime.detectText;
      const triggerStart = withTrigger.indexOf("@file");
      expect(
        runtime.insertReference(
          { start: triggerStart, end: triggerStart + "@file".length },
          fileRef,
          "",
        ),
      ).toBe(true);
      expect(root.querySelectorAll("pre").length).toBe(1);
      expect(root.querySelectorAll("p").length).toBe(1);
      const { clipboardText, detectText, caret } = runtime.projection;
      expect(clipboardText).toBe("```ts\nconst x = 1; @src/a.ts \n```\n\n");
      expect(caret).not.toBeNull();
      expect(detectText.slice(caret! - 2, caret!)).toBe("s ");
    } finally {
      dispose();
    }
  });
});

describe("horizontal rules do not break detect-span edits", () => {
  it("replaces the whole document when pasting over an AllSelection with a leading rule", () => {
    const { runtime, root, dispose } = createRuntime();
    try {
      runtime.paste("---\n\nold");
      selectAll(runtime);
      runtime.paste("new");
      expect(runtime.projection.clipboardText).toBe("new");
      expect(root.querySelector("hr")).toBeNull();
    } finally {
      dispose();
    }
  });

  it("keeps a captured end span when the live selection is AllSelection", () => {
    const { runtime, dispose } = createRuntime();
    try {
      runtime.setDraft("keep me");
      selectAll(runtime);
      expect(runtime.insertAsyncText({ start: 7, end: 7 }, " APPEND")).toBe(true);
      expect(runtime.projection.clipboardText).toBe("keep me APPEND");
    } finally {
      dispose();
    }
  });

  it("places the caret after inserted nodes when wrapping content after a trailing rule", () => {
    const { runtime, dispose } = createRuntime();
    try {
      const view = (runtime as unknown as { view: EditorView }).view;
      const doc = parseMarkdownToDoc(schema, "# Summary\n\n---");
      view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content));
      view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)));
      runtime.flush();
      const atEnd = runtime.detectText.length;
      expect(runtime.insertReference({ start: atEnd, end: atEnd }, fileRef, "")).toBe(true);
      expect(runtime.insertAsyncText(runtime.caretSpan(), "next")).toBe(true);
      expect(runtime.projection.clipboardText).toBe("# Summary\n\n---\n\n@src/a.ts next");
    } finally {
      dispose();
    }
  });

  it("places the caret after inserted text when wrapping content after a trailing rule", () => {
    const { runtime, dispose } = createRuntime();
    try {
      const view = (runtime as unknown as { view: EditorView }).view;
      const doc = parseMarkdownToDoc(schema, "# Summary\n\n---");
      view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content));
      view.dispatch(view.state.tr.setSelection(Selection.atEnd(view.state.doc)));
      runtime.flush();
      const atEnd = runtime.detectText.length;
      expect(runtime.replaceText({ start: atEnd, end: atEnd }, "val")).toBe(true);
      expect(runtime.insertAsyncText(runtime.caretSpan(), "next")).toBe(true);
      expect(runtime.projection.clipboardText).toBe("# Summary\n\n---\n\nvalnext");
    } finally {
      dispose();
    }
  });

  it("maps spans at the start and end of a horizontal rule", () => {
    const leading = parseMarkdownToDoc(schema, "---\n\nhello");
    const leadingState = EditorState.create({ doc: leading });
    const leadingProjection = projectComposer(leadingState);
    expect(leadingProjection.detectText).toBe("\nhello");
    const replaced = $replaceDetectSpanWithText(
      leadingState.tr,
      { start: 0, end: leadingProjection.detectText.length },
      "plain",
    );
    expect(replaced?.doc.textContent).toBe("plain");

    const trailing = parseMarkdownToDoc(schema, "# Summary\n\n---");
    const trailingState = EditorState.create({ doc: trailing });
    const trailingProjection = projectComposer(trailingState);
    expect(trailingProjection.detectText).toBe("Summary\n");
    const atEnd = trailingProjection.detectText.length;
    const inserted = $replaceDetectSpanWithNodes(trailingState.tr, { start: atEnd, end: atEnd }, [
      schema.node("reference_chip", { ...fileRef, occurrenceId: 1 }),
      schema.text(" "),
    ]);
    expect(inserted).not.toBeNull();
    expect(inserted!.doc.lastChild?.type.name).toBe("paragraph");
    expect(inserted!.doc.textContent).toContain("@src/a.ts");
  });

  it("claims a slash command after a leading rule", () => {
    const { runtime, dispose } = createRuntime();
    try {
      runtime.paste("---\n\n/plan");
      expect(
        runtime.replaceCommandClaim({ start: 0, end: runtime.detectText.length }, "/goal "),
      ).toBe(true);
      expect(runtime.projection.clipboardText).toBe("/goal ");
    } finally {
      dispose();
    }
  });
});

describe("slice serialization and nested tables", () => {
  it("copies only selected text from code blocks and headings", () => {
    const code = parseMarkdownToDoc(schema, "```ts\nconst a = 1;\nconst b = 2;\n```");
    const codeSlice = TextSelection.create(code, 1, 13).content();
    expect(serializeSliceToText(schema, codeSlice)).toBe("const a = 1;");

    const heading = parseMarkdownToDoc(schema, "## Release checklist");
    const headingSlice = TextSelection.create(heading, 1 + 8, 1 + 17).content();
    expect(serializeSliceToText(schema, headingSlice)).toBe("checklist");
  });

  it("keeps inline formatting and links when copying a rich text selection", () => {
    const doc = parseMarkdownToDoc(schema, "**bold** tail [site](https://example.org)");
    const find = (needle: string) => {
      let pos = -1;
      doc.descendants((node, at) => {
        if (pos < 0 && node.isText && node.text?.includes(needle)) {
          pos = at + node.text.indexOf(needle);
        }
      });
      return pos;
    };
    const bold = find("bold");
    expect(serializeSliceToText(schema, TextSelection.create(doc, bold, bold + 4).content())).toBe(
      "**bold**",
    );
    const site = find("site");
    expect(serializeSliceToText(schema, TextSelection.create(doc, site, site + 4).content())).toBe(
      "[site](https://example.org)",
    );
  });

  it.each([
    "> | a | b |\n> | - | - |\n> | 1 | 2 |",
    "- item\n\n  | a | b |\n  | - | - |\n  | 1 | 2 |",
    "1. item\n\n   | a | b |\n   | - | - |",
    "- | a | b |\n  | - | - |\n  | 1 | 2 |",
    "> - | a | b |\n>   | - | - |\n>   | 1 | 2 |",
    "1. | a | b |\n   | - | - |\n   | 1 | 2 |",
  ])("does not double the container prefix on nested tables: %s", (source) => {
    const doc = parseMarkdownToDoc(schema, source);
    expect(serializeDocToMarkdown(doc).text).toBe(source);
  });
});
