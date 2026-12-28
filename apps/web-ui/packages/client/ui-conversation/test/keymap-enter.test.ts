// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { DraftEditorRuntime } from "../src/client/input/editor/runtime.ts";
import { registerComposerKeymap } from "../src/client/input/editor/keymap.ts";

function setup(coarse = false, menu = false) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(pointer: coarse)" && coarse,
  }));
  const root = document.createElement("div");
  document.body.append(root);
  const editor = new DraftEditorRuntime({
    onUpdate: () => {},
    openReference: () => false,
    activeClaimToken: () => null,
    lexicon: () => new Map(),
    resolveLexicon: () => undefined,
  });
  editor.setRootElement(root);
  const sends: boolean[] = [];
  const recalls: string[] = [];
  const picks: string[] = [];
  const suggestions: string[] = [];
  registerComposerKeymap(editor, {
    arbitrate: (key) => {
      if (!menu) return "pass";
      picks.push(key);
      return "pick-highlighted";
    },
    suggestionKey: (key) => {
      suggestions.push(key);
      return true;
    },
    space: () => false,
    dismissPopup: () => {},
    canSubmit: () => true,
    recallHistory: (direction) => {
      recalls.push(direction);
      return true;
    },
    submit: (accelerated) => sends.push(accelerated),
    intakeFiles: () => {},
    pasteText: () => {},
  });
  function press(key: string, init: KeyboardEventInit = {}) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    root.dispatchEvent(event);
    return event.defaultPrevented;
  }
  return { editor, root, press, sends, recalls, picks, suggestions };
}

describe("composer keyboard", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it.each([false, true])("routes Enter and modified Enter (coarse: %s)", (coarse) => {
    const { editor, press, sends } = setup(coarse);
    try {
      expect(press("Enter", { isComposing: true })).toBe(false);
      expect(press("Enter", { altKey: true })).toBe(false);
      expect(press("Enter", { shiftKey: true })).toBe(true);
      expect(editor.detectText).toBe("\n");
      expect(press("Enter")).toBe(true);
      expect(editor.detectText).toBe(coarse ? "\n\n" : "\n");
      expect(press("Enter", { ctrlKey: true })).toBe(true);
      expect(press("Enter", { metaKey: true })).toBe(true);
      expect(press("Enter", { ctrlKey: true, repeat: true })).toBe(true);
      expect(sends).toEqual(coarse ? [true, true] : [false, true, true]);
    } finally {
      editor.dispose();
    }
  });

  it.each([false, true])("arbitrates the menu before Enter (coarse: %s)", (coarse) => {
    const { editor, press, picks, sends } = setup(coarse, true);
    try {
      expect(press("Enter")).toBe(true);
      expect(press("Tab", { shiftKey: true })).toBe(true);
      expect(picks).toEqual(["enter", "tabBack"]);
      expect(sends).toEqual([]);
      expect(editor.detectText).toBe("");
    } finally {
      editor.dispose();
    }
  });

  it("routes unmodified Tab and Escape to inline suggestions when the menu passes", () => {
    const { editor, press, suggestions } = setup(false, false);
    try {
      expect(press("Tab")).toBe(true);
      expect(press("Escape")).toBe(true);
      expect(press("Tab", { shiftKey: true })).toBe(false);
      expect(press("Tab", { isComposing: true })).toBe(false);
      expect(suggestions).toEqual(["Tab", "Escape"]);
    } finally {
      editor.dispose();
    }
  });

  it("recalls prompts only at the live draft end, outside composition and without modifiers", () => {
    const { editor, root, press, recalls } = setup();
    try {
      editor.setDraft("hello");
      const text = root.querySelector("p")!.firstChild!;
      document.getSelection()!.collapse(text, 5);
      expect(press("ArrowUp")).toBe(true);
      expect(press("ArrowDown")).toBe(true);
      expect(press("ArrowUp", { isComposing: true })).toBe(false);
      expect(press("ArrowUp", { shiftKey: true })).toBe(false);
      document.getSelection()!.collapse(text, 2);
      expect(press("ArrowUp")).toBe(false);
      expect(recalls).toEqual(["older", "newer"]);
    } finally {
      editor.dispose();
    }
  });

  it("moves to visual line boundaries only on Apple platforms", () => {
    const platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
    const { editor, press } = setup();
    const modify = vi.fn();
    document.getSelection()!.modify = modify;
    try {
      expect(press("Home")).toBe(true);
      expect(press("End", { shiftKey: true })).toBe(true);
      expect(press("Home", { isComposing: true })).toBe(false);
      platform.mockReturnValue("Win32");
      expect(press("End")).toBe(false);
      expect(modify.mock.calls).toEqual([
        ["move", "backward", "lineboundary"],
        ["extend", "forward", "lineboundary"],
      ]);
    } finally {
      editor.dispose();
    }
  });

  it("clears the composition flag without changing the draft and guards late Safari Enter", () => {
    const { editor, root, press, sends } = setup();
    try {
      const before = editor.projection;
      root.dispatchEvent(new CompositionEvent("compositionstart"));
      expect(root.hasAttribute("data-composer-composing")).toBe(true);
      root.dispatchEvent(new CompositionEvent("compositionend"));
      expect(root.hasAttribute("data-composer-composing")).toBe(false);
      expect(press("Enter")).toBe(false);
      expect(sends).toEqual([]);
      expect(editor.projection).toBe(before);
    } finally {
      editor.dispose();
    }
  });

  it("submits on the first Enter after Chinese IME commit on Safari within ProseMirror's 200ms window", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    vi.spyOn(navigator, "vendor", "get").mockReturnValue("Apple Computer, Inc.");
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    try {
      const { DraftEditorRuntime: SafariRuntime } =
        await import("../src/client/input/editor/runtime.ts");
      const { registerComposerKeymap: registerSafariKeymap } =
        await import("../src/client/input/editor/keymap.ts");
      const root = document.createElement("div");
      document.body.append(root);
      const editor = new SafariRuntime({
        onUpdate: () => {},
        openReference: () => false,
        activeClaimToken: () => null,
        lexicon: () => new Map(),
        resolveLexicon: () => undefined,
      });
      editor.setRootElement(root);
      const sends: boolean[] = [];
      registerSafariKeymap(editor, {
        arbitrate: () => "pass",
        space: () => false,
        dismissPopup: () => {},
        canSubmit: () => true,
        recallHistory: () => false,
        submit: (accelerated) => sends.push(accelerated),
        intakeFiles: () => {},
        pasteText: () => {},
      });
      const press = (key: string, init: KeyboardEventInit = {}) => {
        const event = new KeyboardEvent("keydown", {
          key,
          bubbles: true,
          cancelable: true,
          ...init,
        });
        root.dispatchEvent(event);
        return event.defaultPrevented;
      };
      try {
        editor.setDraft("你好");
        root.dispatchEvent(new CompositionEvent("compositionstart"));
        root.dispatchEvent(new CompositionEvent("compositionend"));

        // Same-tick (< 10ms) Enter stays unconsumed to guard Safari's reordered IME-confirm Enter.
        expect(press("Enter")).toBe(false);
        expect(sends).toEqual([]);

        // 50ms later (> 10ms, still inside prosemirror-view's 200ms Safari suppression window),
        // Shift+Enter inserts a line break and plain Enter submits on the first press.
        vi.advanceTimersByTime(50);
        expect(press("Enter", { shiftKey: true })).toBe(true);
        expect(editor.detectText).toBe("你好\n");

        expect(press("Enter")).toBe(true);
        expect(sends).toEqual([false]);
      } finally {
        editor.dispose();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
