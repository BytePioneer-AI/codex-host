// @vitest-environment jsdom
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  UNDO_COMMAND,
} from "lexical";
import { afterEach, describe, expect, it } from "vitest";
import { DraftEditorRuntime } from "../src/client/input/editor/runtime.ts";
import { shouldPreserveSelectionOnCompositionStart } from "../src/client/input/editor/ime-selection-replace.ts";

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

function requireSelection(): Selection {
  const selection = document.getSelection();
  if (selection === null) {
    throw new Error("Expected document selection to be available");
  }
  return selection;
}

function selectPlainText(
  runtime: DraftEditorRuntime,
  root: HTMLElement,
  anchorOffset: number,
  focusOffset: number,
): Text {
  runtime.editor.update(
    () => {
      const p = $getRoot().getFirstChild();
      if ($isParagraphNode(p)) {
        const t = p.getFirstChild();
        if ($isTextNode(t)) t.select(anchorOffset, focusOffset);
      }
    },
    { discrete: true },
  );
  const domText = root.querySelector("span")?.firstChild as Text;
  expect(domText).toBeTruthy();
  const domSel = requireSelection();
  domSel.setBaseAndExtent(domText, anchorOffset, domText, focusOffset);
  return domText;
}

function dispatchCompositionInput(root: HTMLElement, data: string): void {
  const event = new InputEvent("input", {
    inputType: "insertCompositionText",
    data,
    bubbles: true,
  });
  if (event.inputType !== "insertCompositionText") {
    Object.defineProperty(event, "inputType", { value: "insertCompositionText" });
  }
  if (event.data !== data) {
    Object.defineProperty(event, "data", { value: data });
  }
  root.dispatchEvent(event);
}

describe("IME composition over non-collapsed selection", () => {
  let teardown: (() => void) | null = null;

  afterEach(() => {
    teardown?.();
    teardown = null;
    document.getSelection()?.removeAllRanges();
  });

  it("checks userAgent gating for Chromium/WebView2 vs Firefox/Safari/mobile", () => {
    expect(
      shouldPreserveSelectionOnCompositionStart(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36 Edg/135.0.0.0",
      ),
    ).toBe(true);
    expect(
      shouldPreserveSelectionOnCompositionStart(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:136.0) Gecko/20100101 Firefox/136.0",
      ),
    ).toBe(false);
    expect(
      shouldPreserveSelectionOnCompositionStart(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Safari/605.1.15",
      ),
    ).toBe(false);
    expect(
      shouldPreserveSelectionOnCompositionStart(
        "Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Mobile Safari/537.36",
      ),
    ).toBe(false);
    expect(
      shouldPreserveSelectionOnCompositionStart(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.3 Mobile/15E148 Safari/604.1",
      ),
    ).toBe(false);
  });

  it("preserves DOM text and selection on compositionstart so Windows TSF does not swallow following characters", async () => {
    const env = mountRuntime();
    teardown = env.cleanup;
    const { runtime, root } = env;

    const original = "音响一样，该想就想，该停就停";
    runtime.setDraft(original);
    // Select "该想就想" (indices 5..9).
    const domText = selectPlainText(runtime, root, 5, 9);

    // Simulate keydown(229) immediately before compositionstart (within 30ms).
    root.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Process", keyCode: 229, bubbles: true }),
    );
    root.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "该想就想", bubbles: true }),
    );

    // Critical invariant: selected text & selection bounds [5..9] MUST remain
    // untouched at compositionstart (no premature deletion shortening the buffer
    // before Windows TSF applies its first SetComposition range). Lexical only
    // appends its trailing COMPOSITION_SUFFIX (\u200b) at the end of the node,
    // which does not shift offsets [0..original.length].
    expect(domText.nodeValue?.replace(/\u200b$/u, "")).toBe(original);
    expect(domText.nodeValue?.slice(5, 9)).toBe("该想就想");
    expect(domText.nodeValue?.slice(9, 14)).toBe("，该停就停");
    expect(runtime.editor.isComposing()).toBe(true);
    const selAfterStart = requireSelection();
    expect(selAfterStart.isCollapsed).toBe(false);
    expect(selAfterStart.getRangeAt(0).startOffset).toBe(5);
    expect(selAfterStart.getRangeAt(0).endOffset).toBe(9);

    // Now simulate Windows TSF replacing the pre-composition bounds [5..9] with pinyin then Chinese.
    const replaceRange = (start: number, end: number, text: string) => {
      const cur = domText.nodeValue ?? "";
      domText.nodeValue = cur.slice(0, start) + text + cur.slice(end);
      const caret = start + text.length;
      requireSelection().setBaseAndExtent(domText, caret, domText, caret);
      dispatchCompositionInput(root, text);
    };

    replaceRange(5, 9, "g");
    await Promise.resolve();
    expect(runtime.editor.getEditorState().read(() => $getRoot().getTextContent())).toBe(
      "音响一样，g，该停就停",
    );

    replaceRange(5, 6, "gaixiangjiuxiang");
    replaceRange(5, 21, "该响就响");
    root.dispatchEvent(new CompositionEvent("compositionend", { data: "该响就响", bubbles: true }));
    await Promise.resolve();

    const finalText = runtime.editor.getEditorState().read(() => $getRoot().getTextContent());
    expect(finalText).toBe("音响一样，该响就响，该停就停");
    expect(domText.nodeValue).toBe("音响一样，该响就响，该停就停");
    expect(runtime.editor.isComposing()).toBe(false);

    runtime.editor.getEditorState().read(() => {
      const sel = $getSelection();
      expect($isRangeSelection(sel)).toBe(true);
      if ($isRangeSelection(sel)) {
        expect(sel.isCollapsed()).toBe(true);
        expect(sel.anchor.offset).toBe(9);
      }
    });

    // Undo cleanly restores the original text in one step.
    runtime.editor.update(
      () => {
        runtime.editor.dispatchCommand(UNDO_COMMAND, undefined);
      },
      { discrete: true },
    );
    expect(runtime.editor.getEditorState().read(() => $getRoot().getTextContent())).toBe(original);
  });

  it("handles backward (right-to-left) selection replacement cleanly", () => {
    const env = mountRuntime();
    teardown = env.cleanup;
    const { runtime, root } = env;

    runtime.setDraft("音响一样，该想就想，该停就停");
    const domText = selectPlainText(runtime, root, 9, 5);

    root.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "该想就想", bubbles: true }),
    );
    expect(domText.nodeValue?.replace(/\u200b$/u, "")).toBe("音响一样，该想就想，该停就停");
    expect(domText.nodeValue?.slice(5, 9)).toBe("该想就想");

    domText.nodeValue = "音响一样，该响就响，该停就停";
    requireSelection().setBaseAndExtent(domText, 9, domText, 9);
    dispatchCompositionInput(root, "该响就响");
    root.dispatchEvent(new CompositionEvent("compositionend", { data: "该响就响", bubbles: true }));

    expect(runtime.editor.getEditorState().read(() => $getRoot().getTextContent())).toBe(
      "音响一样，该响就响，该停就停",
    );
  });

  it("does not leave zero-width space when composition is cancelled immediately", () => {
    const env = mountRuntime();
    teardown = env.cleanup;
    const { runtime, root } = env;

    const original = "音响一样，该想就想，该停就停";
    runtime.setDraft(original);
    const domText = selectPlainText(runtime, root, 5, 9);

    root.dispatchEvent(
      new CompositionEvent("compositionstart", { data: "该想就想", bubbles: true }),
    );
    root.dispatchEvent(new CompositionEvent("compositionend", { data: "", bubbles: true }));

    expect(runtime.editor.isComposing()).toBe(false);
    expect(domText.nodeValue).toBe(original);
    expect(runtime.editor.getEditorState().read(() => $getRoot().getTextContent())).toBe(original);
  });

  it("falls back to Lexical default when selection spans multiple paragraphs", () => {
    const env = mountRuntime();
    teardown = env.cleanup;
    const { runtime, root } = env;

    runtime.editor.update(
      () => {
        const rootNode = $getRoot();
        rootNode.clear();
        const p1 = $createParagraphNode();
        const p2 = $createParagraphNode();
        const t1 = $createTextNode("第一行");
        const t2 = $createTextNode("第二行");
        p1.append(t1);
        p2.append(t2);
        rootNode.append(p1, p2);
        t1.select(1, 3);
        const sel = $getSelection();
        if ($isRangeSelection(sel)) {
          sel.focus.set(t2.getKey(), 2, "text");
        }
      },
      { discrete: true },
    );

    const spans = root.querySelectorAll("span");
    const firstSpan = spans.item(0);
    const secondSpan = spans.item(1);
    if (firstSpan === null || secondSpan === null) {
      throw new Error("Expected two paragraph spans");
    }
    const t1Dom = firstSpan.firstChild as Text;
    const t2Dom = secondSpan.firstChild as Text;
    requireSelection().setBaseAndExtent(t1Dom, 1, t2Dom, 2);

    root.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    // Lexical's default handler removes the cross-paragraph selection and inserts \u200b.
    expect(runtime.editor.isComposing()).toBe(true);
    expect(runtime.editor.getEditorState().read(() => $getRoot().getTextContent())).toBe(
      "第\u200b行",
    );
  });
});
