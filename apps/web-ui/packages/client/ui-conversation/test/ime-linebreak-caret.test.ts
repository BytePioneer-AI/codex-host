// @vitest-environment jsdom
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  INSERT_LINE_BREAK_COMMAND,
} from "lexical";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DraftEditorRuntime } from "../src/client/input/editor/runtime.ts";

function mountRuntime() {
  if (typeof Range.prototype.getBoundingClientRect !== "function") {
    Range.prototype.getBoundingClientRect = () =>
      ({
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        width: 0,
        height: 0,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect;
  }
  const emptyLexicon = new Map<"/" | "@" | "#", readonly string[]>();
  const runtime = new DraftEditorRuntime({
    onUpdate: () => {
      runtime.refreshProjection();
    },
    openReference: () => false,
    activeClaimToken: () => null,
    lexicon: () => emptyLexicon,
    resolveLexicon: () => undefined,
  });
  const dispose = runtime.register();
  const root = document.createElement("div");
  root.contentEditable = "true";
  root.tabIndex = 0;
  document.body.append(root);
  runtime.editor.setRootElement(root);
  root.focus();
  return {
    runtime,
    root,
    cleanup: () => {
      dispose();
      root.remove();
    },
  };
}

/**
 * Build the exact #2677 document via Shift+Enter LineBreakNodes:
 * Line 1: A
 * Line 2: B
 * Line 3: (blank line, caret placed here)
 * Line 4: C
 */
function seedMiddleBlankLine(runtime: DraftEditorRuntime): void {
  runtime.editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const paragraph = $createParagraphNode();
      const textB = $createTextNode("B");
      paragraph.append(
        $createTextNode("A"),
        $createLineBreakNode(),
        textB,
        $createLineBreakNode(),
        $createTextNode("C"),
      );
      root.append(paragraph);
      textB.selectEnd();
    },
    { discrete: true },
  );
  runtime.editor.update(
    () => {
      runtime.editor.dispatchCommand(INSERT_LINE_BREAK_COMMAND, false);
    },
    { discrete: true },
  );
  // In jsdom, set DOM selection explicitly to the blank line (between the two <br>s)
  // because jsdom does not always mirror contentEditable focus/selection automatically.
  const paragraph = runtime.editor.getRootElement()!.querySelector("p")!;
  const domSel = document.getSelection()!;
  domSel.setBaseAndExtent(paragraph, 4, paragraph, 4);
}

/** Simulate compositionstart + input on the blank line, returning the composed DOM span and following <br>. */
function composeOnBlankLine(
  root: HTMLElement,
  committed: string,
): {
  paragraph: HTMLElement;
  composedSpan: HTMLElement;
  followingBr: HTMLElement;
  nextLineText: Text;
} {
  root.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  const paragraph = root.querySelector("p")!;
  const spans = [...paragraph.querySelectorAll("span")];
  // Expected children: span("A"), br, span("B"), br, span("\u200b"), br, span("C")
  expect(spans).toHaveLength(4);
  const composedSpan = spans[2]!;
  const followingBr = composedSpan.nextSibling as HTMLElement;
  const nextLineSpan = spans[3]!;
  expect(followingBr.nodeName).toBe("BR");

  const composedText = composedSpan.firstChild as Text;
  composedText.nodeValue = `\u200b${committed}`;
  const domSel = document.getSelection()!;
  domSel.setBaseAndExtent(
    composedText,
    composedText.nodeValue.length,
    composedText,
    composedText.nodeValue.length,
  );
  root.dispatchEvent(
    new InputEvent("input", {
      bubbles: true,
      inputType: "insertCompositionText",
      data: committed,
      isComposing: true,
    }),
  );

  return {
    paragraph,
    composedSpan,
    followingBr,
    nextLineText: nextLineSpan.firstChild as Text,
  };
}

describe("IME caret preservation before LineBreakNode (#2677)", () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  it("keeps caret at end of committed text when compositionend reports DOM selection on the following <br> (offset 0)", () => {
    const { runtime, root, cleanup } = mountRuntime();
    try {
      seedMiddleBlankLine(runtime);
      expect(runtime.projection.detectText).toBe("A\nB\n\nC");
      expect(runtime.projection.caret).toBe(4);

      const { followingBr } = composeOnBlankLine(root, "你好");

      // Reproduce WebView2 + Sogou IME reporting DOM selection on the following <br> at offset 0.
      const domSel = document.getSelection()!;
      domSel.setBaseAndExtent(followingBr, 0, followingBr, 0);
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));

      expect(runtime.projection.detectText).toBe("A\nB\n你好\nC");
      expect(runtime.projection.caret).toBe(6);

      // Subsequent typing lands immediately after "你好" on line 3, not before "C" on line 4.
      runtime.editor.update(
        () => {
          const sel = $getSelection();
          if ($isRangeSelection(sel)) sel.insertText("世界");
        },
        { discrete: true },
      );
      expect(runtime.projection.detectText).toBe("A\nB\n你好世界\nC");
      expect(runtime.projection.caret).toBe(8);
    } finally {
      cleanup();
    }
  });

  it("keeps caret at end of committed text when compositionend reports DOM selection past <br> on next line", () => {
    const { runtime, root, cleanup } = mountRuntime();
    try {
      seedMiddleBlankLine(runtime);
      const { nextLineText } = composeOnBlankLine(root, "你好");

      const domSel = document.getSelection()!;
      domSel.setBaseAndExtent(nextLineText, 0, nextLineText, 0);
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));

      expect(runtime.projection.detectText).toBe("A\nB\n你好\nC");
      expect(runtime.projection.caret).toBe(6);
      runtime.editor.getEditorState().read(() => {
        const sel = $getSelection();
        expect($isRangeSelection(sel)).toBe(true);
        if ($isRangeSelection(sel)) {
          const anchorNode = sel.anchor.getNode();
          expect($isTextNode(anchorNode)).toBe(true);
          expect(anchorNode.getTextContent()).toBe("你好");
          expect(sel.anchor.offset).toBe(2);
        }
      });
    } finally {
      cleanup();
    }
  });

  it("strips zero-width space and keeps caret on composed text when compositionend reports element offset before <br>", () => {
    const { runtime, root, cleanup } = mountRuntime();
    try {
      seedMiddleBlankLine(runtime);
      const { paragraph, followingBr } = composeOnBlankLine(root, "你好");
      const brIndex = [...paragraph.childNodes].indexOf(followingBr);

      const domSel = document.getSelection()!;
      domSel.setBaseAndExtent(paragraph, brIndex, paragraph, brIndex);
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));

      expect(runtime.projection.detectText).toBe("A\nB\n你好\nC");
      expect(runtime.projection.caret).toBe(6);
    } finally {
      cleanup();
    }
  });

  it("absorbs a spurious trailing selectionchange onto <br> right after compositionend, but allows intentional arrow navigation", async () => {
    vi.useFakeTimers();
    const { runtime, root, cleanup } = mountRuntime();
    try {
      seedMiddleBlankLine(runtime);
      const { composedSpan, followingBr, nextLineText } = composeOnBlankLine(root, "你好");

      // Normal compositionend keeps caret inside composedSpan.
      const composedText = composedSpan.firstChild as Text;
      const domSel = document.getSelection()!;
      domSel.setBaseAndExtent(
        composedText,
        composedText.nodeValue!.length,
        composedText,
        composedText.nodeValue!.length,
      );
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));
      expect(runtime.projection.detectText).toBe("A\nB\n你好\nC");
      expect(runtime.projection.caret).toBe(6);

      // Spurious browser/IME selectionchange onto <br> right after commit is reverted.
      domSel.setBaseAndExtent(followingBr, 0, followingBr, 0);
      document.dispatchEvent(new Event("selectionchange"));
      await Promise.resolve();
      expect(runtime.projection.caret).toBe(6);

      // Intentional user keydown clears the guard immediately so ArrowRight / click moves to |C.
      root.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "ArrowRight" }));
      domSel.setBaseAndExtent(nextLineText, 0, nextLineText, 0);
      document.dispatchEvent(new Event("selectionchange"));
      await Promise.resolve();
      expect(runtime.projection.caret).toBe(7);
    } finally {
      cleanup();
    }
  });

  it("does not override selection when a pointer click onto the next line ends composition", () => {
    const { runtime, root, cleanup } = mountRuntime();
    try {
      seedMiddleBlankLine(runtime);
      const { nextLineText } = composeOnBlankLine(root, "你好");

      root.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      const domSel = document.getSelection()!;
      domSel.setBaseAndExtent(nextLineText, 0, nextLineText, 0);
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));

      expect(runtime.projection.detectText).toBe("A\nB\n你好\nC");
      expect(runtime.projection.caret).toBe(7);
    } finally {
      cleanup();
    }
  });

  it("preserves pointer-click exemption across mousedown -> input(insertCompositionText) -> compositionend and recovers text when model only holds placeholder", () => {
    const { runtime, root, cleanup } = mountRuntime();
    try {
      // Case 1: Chromium/WebView2 dispatches input(insertCompositionText) between mousedown and compositionend.
      seedMiddleBlankLine(runtime);
      const { composedSpan, nextLineText } = composeOnBlankLine(root, "你");
      const composedText = composedSpan.firstChild as Text;
      const domSel = document.getSelection()!;

      root.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      composedText.nodeValue = "\u200b你好";
      root.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertCompositionText",
          data: "你好",
          isComposing: true,
        }),
      );
      domSel.setBaseAndExtent(nextLineText, 0, nextLineText, 0);
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));

      expect(runtime.projection.detectText).toBe("A\nB\n你好\nC");
      expect(runtime.projection.caret).toBe(7);

      // Case 2: mousedown -> compositionend when model still holds only "\u200b" while event.data carries committed text.
      seedMiddleBlankLine(runtime);
      const p = root.querySelector("p")!;
      const brs = p.querySelectorAll("br");
      const nextSpan = brs[2]!.nextSibling as HTMLElement;
      const nextText2 = nextSpan.firstChild as Text;
      domSel.setBaseAndExtent(p, 4, p, 4);
      root.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      root.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      domSel.setBaseAndExtent(nextText2, 0, nextText2, 0);
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "世界" }));

      expect(runtime.projection.detectText).toBe("A\nB\n世界\nC");
      expect(runtime.projection.caret).toBe(7);
    } finally {
      cleanup();
    }
  });

  it("preserves caret across cross-task input -> compositionend when (<br>, 0) is resolved by Lexical selection", async () => {
    const { runtime, root, cleanup } = mountRuntime();
    try {
      seedMiddleBlankLine(runtime);
      const { followingBr } = composeOnBlankLine(root, "你好");

      // Flush the pending microtask from `input` so `compositionend` clones a fresh EditorState
      // and resolves `(<br>, 0)` through Lexical's `$internalResolveSelectionPoint` (`index + 1`).
      await Promise.resolve();

      const domSel = document.getSelection()!;
      domSel.setBaseAndExtent(followingBr, 0, followingBr, 0);
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));

      expect(runtime.projection.detectText).toBe("A\nB\n你好\nC");
      expect(runtime.projection.caret).toBe(6);
    } finally {
      cleanup();
    }
  });

  it("preserves caret when composing at the end of a non-empty line before <br> or on a blank paragraph", () => {
    const { runtime, root, cleanup } = mountRuntime();
    try {
      // End of non-empty line B before <br>C.
      runtime.editor.update(
        () => {
          const rootNode = $getRoot();
          rootNode.clear();
          const paragraph = $createParagraphNode();
          const textB = $createTextNode("B");
          paragraph.append(
            $createTextNode("A"),
            $createLineBreakNode(),
            textB,
            $createLineBreakNode(),
            $createTextNode("C"),
          );
          rootNode.append(paragraph);
          textB.selectEnd();
        },
        { discrete: true },
      );
      const pSingle = root.querySelector("p")!;
      const spanB = pSingle.querySelectorAll("span")[1]!;
      const brAfterB = spanB.nextSibling as HTMLElement;
      const domSel = document.getSelection()!;
      const bText = spanB.firstChild as Text;
      domSel.setBaseAndExtent(bText, 1, bText, 1);

      root.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      bText.nodeValue = "B你好";
      domSel.setBaseAndExtent(bText, 3, bText, 3);
      root.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertCompositionText",
          data: "你好",
          isComposing: true,
        }),
      );
      domSel.setBaseAndExtent(brAfterB, 0, brAfterB, 0);
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));

      expect(runtime.projection.detectText).toBe("A\nB你好\nC");
      expect(runtime.projection.caret).toBe(5);

      // Multi-paragraph blank line (e.g. restored draft A\nB\n\nC).
      runtime.setDraft("A\nB\n\nC");
      const paragraphs = [...root.querySelectorAll("p")];
      expect(paragraphs).toHaveLength(4);
      const blankParagraph = paragraphs[2]!;
      const nextParagraphSpan = paragraphs[3]!.querySelector("span")!;
      const nextParagraphText = nextParagraphSpan.firstChild as Text;
      domSel.setBaseAndExtent(blankParagraph, 0, blankParagraph, 0);

      root.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      const composedSpan = blankParagraph.querySelector("span")!;
      const composedText = composedSpan.firstChild as Text;
      composedText.nodeValue = "\u200b你好";
      domSel.setBaseAndExtent(composedText, 3, composedText, 3);
      root.dispatchEvent(
        new InputEvent("input", {
          bubbles: true,
          inputType: "insertCompositionText",
          data: "你好",
          isComposing: true,
        }),
      );

      // Drift onto next paragraph start on compositionend.
      domSel.setBaseAndExtent(nextParagraphText, 0, nextParagraphText, 0);
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "你好" }));

      expect(runtime.projection.detectText).toBe("A\nB\n你好\nC");
      expect(runtime.projection.caret).toBe(6);
    } finally {
      cleanup();
    }
  });

  it("leaves trailing blank-line composition and cancelled empty composition untouched", () => {
    const { runtime, root, cleanup } = mountRuntime();
    try {
      seedMiddleBlankLine(runtime);
      const { composedSpan } = composeOnBlankLine(root, "");
      const composedText = composedSpan.firstChild as Text;
      composedText.nodeValue = "";
      const domSel = document.getSelection()!;
      domSel.setBaseAndExtent(composedText, 0, composedText, 0);
      root.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: "" }));
      expect(runtime.projection.detectText).toBe("A\nB\n\nC");
    } finally {
      cleanup();
    }
  });
});
