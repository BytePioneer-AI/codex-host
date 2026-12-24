// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { DraftEditorRuntime } from "../src/client/input/editor/runtime.ts";

function createRuntime(): { runtime: DraftEditorRuntime; dispose: () => void } {
  const emptyLexicon = new Map<"/" | "@" | "#", readonly string[]>();
  const runtime = new DraftEditorRuntime({
    onUpdate: () => {},
    openReference: () => false,
    activeClaimToken: () => null,
    lexicon: () => emptyLexicon,
    resolveLexicon: () => undefined,
  });
  runtime.setRootElement(document.createElement("div"));
  const dispose = () => runtime.dispose();
  return { runtime, dispose };
}

function inspectNodes(runtime: DraftEditorRuntime): {
  rawNewlineTextNodes: string[];
  lineBreakCount: number;
} {
  const root = runtime.getRootElement()!;
  const rawNewlineTextNodes = [...root.querySelectorAll("p")]
    .map((p) => p.textContent)
    .filter((text) => /[\r\n]/u.test(text));
  const lineBreakCount = root.querySelectorAll("br:not(.ProseMirror-trailingBreak)").length;
  return { rawNewlineTextNodes, lineBreakCount };
}

describe("DraftEditorRuntime multiline insertion", () => {
  it.each([
    {
      label: "trailing LF on unfocused editor",
      seed: null,
      text: "第一行\n第二行\n第三行\n",
      expectedDraft: "第一行\n第二行\n第三行\n",
      expectedLineBreaks: 3,
    },
    {
      label: "CRLF inside existing draft",
      seed: "前缀",
      text: "第一行\r\n第二行\r\n",
      expectedDraft: "前缀第一行\n第二行\n",
      expectedLineBreaks: 2,
    },
  ])(
    "converts pasted newlines into LineBreakNodes ($label)",
    ({ seed, text, expectedDraft, expectedLineBreaks }) => {
      const { runtime, dispose } = createRuntime();
      try {
        if (seed !== null) runtime.setDraft(seed);
        runtime.paste(text);

        expect(runtime.projection.detectText).toBe(expectedDraft);
        expect(runtime.projection.clipboardText).toBe(expectedDraft);
        expect(runtime.projection.caret).toBe(expectedDraft.length);
        expect(inspectNodes(runtime)).toEqual({
          rawNewlineTextNodes: [],
          lineBreakCount: expectedLineBreaks,
        });
      } finally {
        dispose();
      }
    },
  );

  it("converts multiline async insertions into LineBreakNodes without affecting single-line replacements", () => {
    const { runtime, dispose } = createRuntime();
    try {
      runtime.setDraft("开头结尾");
      expect(runtime.insertAsyncText({ start: 2, end: 2 }, "第一行\r\n第二行\n")).toBe(true);
      expect(runtime.projection.clipboardText).toBe("开头第一行\n第二行\n结尾");
      expect(inspectNodes(runtime)).toEqual({
        rawNewlineTextNodes: [],
        lineBreakCount: 2,
      });

      expect(runtime.replaceText({ start: 0, end: 2 }, "/plan ")).toBe(true);
      expect(runtime.projection.clipboardText).toBe("/plan 第一行\n第二行\n结尾");
      expect(runtime.replaceText({ start: 0, end: 6 }, "")).toBe(true);
      expect(runtime.projection.clipboardText).toBe("第一行\n第二行\n结尾");
    } finally {
      dispose();
    }
  });
});
