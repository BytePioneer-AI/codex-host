import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  createEditor,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_DOWN_COMMAND,
  KEY_ENTER_COMMAND,
} from "lexical";
import { JSDOM } from "jsdom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArbitrateOutcome } from "../src/client/contract/draft-editor.ts";
import {
  registerComposerKeymap,
  type ComposerKeymapHandlers,
} from "../src/client/input/editor/keymap.ts";

function stubPointerCoarse(coarse: boolean): void {
  vi.stubGlobal("window", {
    matchMedia: (query: string) => ({
      matches: query === "(pointer: coarse)" && coarse,
    }),
  });
}

function createEnterEvent(overrides: Partial<KeyboardEvent> = {}): {
  event: KeyboardEvent;
  preventDefault: ReturnType<typeof vi.fn>;
} {
  const preventDefault = vi.fn();
  const event = {
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    repeat: false,
    isComposing: false,
    keyCode: 13,
    getModifierState: () => false,
    preventDefault,
    ...overrides,
  } as unknown as KeyboardEvent;
  return { event, preventDefault };
}

function createHandlers(
  arbitrateOutcome: ArbitrateOutcome = "pass",
  recallHistory: (direction: "older" | "newer") => boolean = () => false,
): {
  handlers: ComposerKeymapHandlers;
  submit: ReturnType<typeof vi.fn>;
  arbitrate: ReturnType<typeof vi.fn>;
  recallHistory: ReturnType<typeof vi.fn>;
} {
  const submit = vi.fn();
  const arbitrate = vi.fn(() => arbitrateOutcome);
  const recall = vi.fn(recallHistory);
  return {
    handlers: {
      arbitrate,
      space: () => false,
      dismissPopup: () => {},
      recallHistory: recall,
      canSubmit: () => true,
      submit,
      intakeFiles: () => {},
      pasteText: () => {},
    },
    submit,
    arbitrate,
    recallHistory: recall,
  };
}

describe("registerComposerKeymap Enter behavior", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each<{
    label: string;
    coarse: boolean;
    eventOverrides?: Partial<KeyboardEvent>;
    arbitrateOutcome?: ArbitrateOutcome;
    expectedHandled: boolean;
    expectedPrevented: boolean;
    expectedSubmitArgs: [boolean] | null;
  }>([
    {
      label: "coarse pointer plain Enter falls through to line break",
      coarse: true,
      expectedHandled: false,
      expectedPrevented: false,
      expectedSubmitArgs: null,
    },
    {
      label: "coarse pointer Ctrl+Enter submits accelerated",
      coarse: true,
      eventOverrides: { ctrlKey: true },
      expectedHandled: true,
      expectedPrevented: true,
      expectedSubmitArgs: [true],
    },
    {
      label: "coarse pointer Cmd+Enter submits accelerated",
      coarse: true,
      eventOverrides: { metaKey: true },
      expectedHandled: true,
      expectedPrevented: true,
      expectedSubmitArgs: [true],
    },
    {
      label: "fine pointer plain Enter submits",
      coarse: false,
      expectedHandled: true,
      expectedPrevented: true,
      expectedSubmitArgs: [false],
    },
    {
      label: "coarse pointer IME composition Enter is left to browser",
      coarse: true,
      eventOverrides: { isComposing: true },
      expectedHandled: true,
      expectedPrevented: false,
      expectedSubmitArgs: null,
    },
    {
      label: "fine pointer IME composition Enter is left to browser",
      coarse: false,
      eventOverrides: { isComposing: true },
      expectedHandled: true,
      expectedPrevented: false,
      expectedSubmitArgs: null,
    },
    {
      label: "coarse pointer menu arbitration consumes Enter",
      coarse: true,
      arbitrateOutcome: "pick-highlighted",
      expectedHandled: true,
      expectedPrevented: true,
      expectedSubmitArgs: null,
    },
    {
      label: "fine pointer menu arbitration consumes Enter",
      coarse: false,
      arbitrateOutcome: "pick-highlighted",
      expectedHandled: true,
      expectedPrevented: true,
      expectedSubmitArgs: null,
    },
  ])(
    "$label",
    ({
      coarse,
      eventOverrides,
      arbitrateOutcome,
      expectedHandled,
      expectedPrevented,
      expectedSubmitArgs,
    }) => {
      stubPointerCoarse(coarse);
      const editor = createEditor({
        namespace: "test-composer-keymap",
        onError: (error) => {
          throw error;
        },
      });
      const { handlers, submit, arbitrate } = createHandlers(arbitrateOutcome);
      const unregister = registerComposerKeymap(editor, handlers);

      try {
        const { event, preventDefault } = createEnterEvent(eventOverrides);
        const handled = editor.dispatchCommand(KEY_ENTER_COMMAND, event);

        expect(handled).toBe(expectedHandled);
        expect(preventDefault).toHaveBeenCalledTimes(expectedPrevented ? 1 : 0);
        if (expectedSubmitArgs === null) {
          expect(submit).not.toHaveBeenCalled();
        } else {
          expect(submit).toHaveBeenCalledTimes(1);
          expect(submit).toHaveBeenCalledWith(...expectedSubmitArgs);
        }
        if (arbitrateOutcome !== undefined) {
          expect(arbitrate).toHaveBeenCalledWith("enter", false);
        }
      } finally {
        unregister();
      }
    },
  );
});

describe("registerComposerKeymap history recall and Apple Home/End", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function setupDomEditor(initialText: string, caretOffset: number) {
    const dom = new JSDOM('<div id="root" contenteditable="true"></div>', {
      url: "http://localhost",
    });
    vi.stubGlobal("window", dom.window);
    vi.stubGlobal("document", dom.window.document);
    vi.stubGlobal("Node", dom.window.Node);
    vi.stubGlobal("HTMLElement", dom.window.HTMLElement);
    vi.stubGlobal("Element", dom.window.Element);
    vi.stubGlobal("Range", dom.window.Range);
    vi.stubGlobal("Text", dom.window.Text);
    vi.stubGlobal("MutationObserver", dom.window.MutationObserver);
    vi.stubGlobal("getSelection", dom.window.getSelection.bind(dom.window));
    vi.stubGlobal("getComputedStyle", dom.window.getComputedStyle.bind(dom.window));
    const root = dom.window.document.getElementById("root") as HTMLDivElement;
    const editor = createEditor({
      namespace: "test-keymap-history",
      onError: (error) => {
        throw error;
      },
    });
    editor.setRootElement(root);
    editor.update(
      () => {
        const rootNode = $getRoot();
        rootNode.clear();
        const paragraph = $createParagraphNode();
        if (initialText !== "") paragraph.append($createTextNode(initialText));
        rootNode.append(paragraph);
        if (initialText !== "") {
          const textNode = paragraph.getFirstChild();
          if (textNode !== null && "select" in textNode && typeof textNode.select === "function") {
            textNode.select(caretOffset, caretOffset);
          }
        } else {
          paragraph.selectEnd();
        }
      },
      { discrete: true },
    );
    const selection = dom.window.document.getSelection()!;
    const range = dom.window.document.createRange();
    if (initialText === "") {
      const p = root.firstChild ?? root;
      range.setStart(p, 0);
      range.collapse(true);
    } else {
      const walker = dom.window.document.createTreeWalker(root, dom.window.NodeFilter.SHOW_TEXT);
      const textNode = walker.nextNode()!;
      range.setStart(textNode, caretOffset);
      range.collapse(true);
    }
    selection.removeAllRanges();
    selection.addRange(range);
    return { dom, root, editor, selection };
  }

  it("recalls older/newer prompts on ArrowUp/ArrowDown only when caret is at draft end and not composing", () => {
    const { editor } = setupDomEditor("hello", 5);
    const { handlers, recallHistory } = createHandlers("pass", () => true);
    const unregister = registerComposerKeymap(editor, handlers);

    try {
      const up = createEnterEvent({ key: "ArrowUp", keyCode: 38 });
      expect(editor.dispatchCommand(KEY_ARROW_UP_COMMAND, up.event)).toBe(true);
      expect(recallHistory).toHaveBeenCalledWith("older");
      expect(up.preventDefault).toHaveBeenCalledTimes(1);

      const down = createEnterEvent({ key: "ArrowDown", keyCode: 40 });
      expect(editor.dispatchCommand(KEY_ARROW_DOWN_COMMAND, down.event)).toBe(true);
      expect(recallHistory).toHaveBeenCalledWith("newer");
      expect(down.preventDefault).toHaveBeenCalledTimes(1);

      // IME composition blocks history recall.
      recallHistory.mockClear();
      const imeUp = createEnterEvent({ key: "ArrowUp", keyCode: 229, isComposing: true });
      expect(editor.dispatchCommand(KEY_ARROW_UP_COMMAND, imeUp.event)).toBe(false);
      expect(recallHistory).not.toHaveBeenCalled();

      // Modifier keys block history recall.
      const shiftUp = createEnterEvent({ key: "ArrowUp", keyCode: 38, shiftKey: true });
      expect(editor.dispatchCommand(KEY_ARROW_UP_COMMAND, shiftUp.event)).toBe(false);
      expect(recallHistory).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("does not recall history when caret is in the middle of the draft", () => {
    const { editor } = setupDomEditor("hello", 2);
    const { handlers, recallHistory } = createHandlers("pass", () => true);
    const unregister = registerComposerKeymap(editor, handlers);

    try {
      const up = createEnterEvent({ key: "ArrowUp", keyCode: 38 });
      expect(editor.dispatchCommand(KEY_ARROW_UP_COMMAND, up.event)).toBe(false);
      expect(recallHistory).not.toHaveBeenCalled();
      expect(up.preventDefault).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("maps Home/End to visual line boundary on Apple platforms unless composing or modified", () => {
    vi.stubGlobal("navigator", { platform: "MacIntel" });
    const { editor, selection } = setupDomEditor("hello world", 5);
    const modify = vi.fn();
    (selection as unknown as { modify: typeof modify }).modify = modify;
    const { handlers } = createHandlers("pass");
    const unregister = registerComposerKeymap(editor, handlers);

    try {
      const home = createEnterEvent({ key: "Home", keyCode: 36 });
      expect(editor.dispatchCommand(KEY_DOWN_COMMAND, home.event)).toBe(true);
      expect(home.preventDefault).toHaveBeenCalledTimes(1);
      expect(modify).toHaveBeenCalledWith("move", "backward", "lineboundary");

      const shiftEnd = createEnterEvent({ key: "End", keyCode: 35, shiftKey: true });
      expect(editor.dispatchCommand(KEY_DOWN_COMMAND, shiftEnd.event)).toBe(true);
      expect(shiftEnd.preventDefault).toHaveBeenCalledTimes(1);
      expect(modify).toHaveBeenCalledWith("extend", "forward", "lineboundary");

      // IME composition leaves Home/End untouched.
      modify.mockClear();
      const imeHome = createEnterEvent({ key: "Home", keyCode: 229, isComposing: true });
      editor.dispatchCommand(KEY_DOWN_COMMAND, imeHome.event);
      expect(imeHome.preventDefault).not.toHaveBeenCalled();
      expect(modify).not.toHaveBeenCalled();

      // Non-Apple platforms leave Home/End to the browser.
      vi.stubGlobal("navigator", { platform: "Win32" });
      const winEnd = createEnterEvent({ key: "End", keyCode: 35 });
      editor.dispatchCommand(KEY_DOWN_COMMAND, winEnd.event);
      expect(winEnd.preventDefault).not.toHaveBeenCalled();
      expect(modify).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
  });

  it("clears data-composer-composing on compositionend without scheduling an extra editor update", async () => {
    const { dom, root, editor } = setupDomEditor("hello", 5);
    const { handlers } = createHandlers("pass");
    const unregister = registerComposerKeymap(editor, handlers);
    const updateSpy = vi.spyOn(editor, "update");

    try {
      root.dispatchEvent(new dom.window.Event("compositionstart"));
      expect(root.hasAttribute("data-composer-composing")).toBe(true);

      updateSpy.mockClear();
      root.dispatchEvent(new dom.window.Event("compositionend"));
      await Promise.resolve();

      expect(root.hasAttribute("data-composer-composing")).toBe(false);
      expect(updateSpy).not.toHaveBeenCalled();
    } finally {
      updateSpy.mockRestore();
      unregister();
    }
  });
});
