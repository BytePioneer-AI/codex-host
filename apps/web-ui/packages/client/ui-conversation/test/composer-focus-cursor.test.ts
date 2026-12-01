// @vitest-environment jsdom
import type { Context } from "@deepseek-ai/cordis";
import { createSnapshotStore } from "@deepseek-ai/dsh-client-store";
import { $getSelection, $isRangeSelection } from "lexical";
import type { MouseEvent } from "react";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { InputTriggerController } from "../src/client/contract/input.ts";
import { ComposerContentEditable } from "../src/client/input/editor/ComposerContentEditable.tsx";
import { DraftEditorRuntime } from "../src/client/input/editor/runtime.ts";
import { $selectDetectSpan } from "../src/client/input/editor/span-map.ts";
import {
  focusDraftEditor,
  keepDraftFocus,
  refreshDraftCaret,
} from "../src/client/input/editor/view-binding.ts";
import { SessionInputShell } from "../src/client/input/facade.ts";
import { advancePendingWorkspaceBridge } from "../src/client/skeleton/ConversationContent.tsx";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { WorkspaceId } from "@deepseek-ai/dsh-workspace/types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

if (typeof Range !== "undefined" && typeof Range.prototype.getBoundingClientRect !== "function") {
  Range.prototype.getBoundingClientRect = () =>
    ({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      top: 0,
      right: 0,
      bottom: 0,
      left: 0,
      toJSON: () => ({}),
    }) as DOMRect;
}

function createRuntime(): { runtime: DraftEditorRuntime; dispose: () => void } {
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
  return { runtime, dispose };
}

function createShell(): SessionInputShell {
  const inputTriggers = {
    track: vi.fn(),
    arbitrate: () => "pass" as const,
    onSpace: () => false,
    serializeReference: async (_source: string, ref: string) => ref,
    openReference: () => false,
    adjudicate: async () => undefined,
    lexicon: createSnapshotStore(new Map()),
  } as unknown as InputTriggerController;

  return new SessionInputShell({
    actx: {} as Context,
    inputTriggers: () => inputTriggers,
    defaultSink: vi.fn(async () => ({ kind: "success" as const })),
    commandAttachments: {
      serialize: async () => [],
      release: () => {},
      unsupportedNotice: () => "",
    },
  });
}

function mountEditorDiv(): HTMLDivElement {
  const root = document.createElement("div");
  root.contentEditable = "true";
  root.tabIndex = 0;
  document.body.append(root);
  return root;
}

/**
 * Simulate real Chromium/WebKit behavior: focusing an unfocused contenteditable
 * synchronously places the native DOM caret at offset 0 of its first text node.
 */
function simulateBrowserFocusAtStart(root: HTMLDivElement): void {
  const nativeFocus = root.focus.bind(root);
  root.focus = (options?: FocusOptions): void => {
    const wasFocused = root.contains(document.activeElement);
    nativeFocus(options);
    if (!wasFocused) {
      const sel = window.getSelection();
      if (sel !== null) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
        const firstText = walker.nextNode();
        const range = document.createRange();
        if (firstText !== null) {
          range.setStart(firstText, 0);
        } else {
          range.setStart(root.firstChild ?? root, 0);
        }
        range.collapse(true);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
  };
}

function readRangeOffsets(runtime: DraftEditorRuntime): { anchor: number; focus: number } | null {
  return runtime.editor.getEditorState().read(() => {
    const sel = $getSelection();
    if (!$isRangeSelection(sel)) return null;
    return { anchor: sel.anchor.offset, focus: sel.focus.offset };
  });
}

describe("composer focus and caret preservation", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  it("focusDraftEditor preserves Lexical caret instead of jumping to offset 0 when browser focus resets DOM caret", async () => {
    const { runtime, dispose } = createRuntime();
    const root = mountEditorDiv();
    const other = document.createElement("button");
    document.body.append(other);

    try {
      runtime.editor.setRootElement(root);
      runtime.setDraft("hello world");
      runtime.editor.update(
        () => {
          $selectDetectSpan({ start: 5, end: 5 });
        },
        { discrete: true },
      );

      // Blur editor and clear DOM selection, simulating session switch or overlay close.
      other.focus();
      window.getSelection()?.removeAllRanges();
      simulateBrowserFocusAtStart(root);

      const reveal = vi.fn();
      focusDraftEditor(runtime.editor, reveal);
      await Promise.resolve();

      expect(document.activeElement).toBe(root);
      expect(reveal).toHaveBeenCalledTimes(1);
      expect(readRangeOffsets(runtime)).toEqual({ anchor: 5, focus: 5 });
      expect(window.getSelection()?.anchorOffset).toBe(5);
      expect(window.getSelection()?.focusOffset).toBe(5);
    } finally {
      dispose();
    }
  });

  it("focusDraftEditor preserves backward range selection direction across unfocused focus restore", async () => {
    const { runtime, dispose } = createRuntime();
    const root = mountEditorDiv();
    const other = document.createElement("button");
    document.body.append(other);

    try {
      runtime.editor.setRootElement(root);
      runtime.setDraft("hello world");
      runtime.editor.update(
        () => {
          $selectDetectSpan({ start: 6, end: 11 });
          const sel = $getSelection();
          if ($isRangeSelection(sel)) {
            sel.anchor.offset = 11;
            sel.focus.offset = 6;
          }
        },
        { discrete: true },
      );

      other.focus();
      window.getSelection()?.removeAllRanges();
      simulateBrowserFocusAtStart(root);

      focusDraftEditor(runtime.editor, () => {});
      await Promise.resolve();

      expect(readRangeOffsets(runtime)).toEqual({ anchor: 11, focus: 6 });
    } finally {
      dispose();
    }
  });

  it("focusDraftEditor does not disrupt active IME composition when already focused", async () => {
    const { runtime, dispose } = createRuntime();
    const root = mountEditorDiv();

    try {
      runtime.editor.setRootElement(root);
      runtime.setDraft("hello");
      root.focus();
      const focusSpy = vi.spyOn(runtime.editor, "focus");
      const updateSpy = vi.spyOn(runtime.editor, "update");
      vi.spyOn(runtime.editor, "isComposing").mockReturnValue(true);

      const reveal = vi.fn();
      focusDraftEditor(runtime.editor, reveal);
      await Promise.resolve();

      expect(focusSpy).not.toHaveBeenCalled();
      expect(updateSpy).not.toHaveBeenCalled();
      expect(reveal).not.toHaveBeenCalled();
    } finally {
      dispose();
    }
  });

  it("focusDraftEditor restores saved caret on an already-focused host whose DOM selection collapsed to (root, 0)", () => {
    const { runtime, dispose } = createRuntime();
    const root = mountEditorDiv();

    try {
      runtime.setDraft("hello world");
      runtime.editor.update(
        () => {
          $selectDetectSpan({ start: 5, end: 5 });
        },
        { discrete: true },
      );

      // Simulate swapping editors on a resident already-focused div where the browser
      // collapsed DOM selection to (root, 0) during root rebinding.
      root.focus();
      runtime.editor.setRootElement(root);
      const sel = window.getSelection()!;
      const collapsedAtRoot = document.createRange();
      collapsedAtRoot.setStart(root, 0);
      collapsedAtRoot.collapse(true);
      sel.removeAllRanges();
      sel.addRange(collapsedAtRoot);

      const reveal = vi.fn();
      focusDraftEditor(runtime.editor, reveal);

      expect(reveal).toHaveBeenCalledTimes(1);
      expect(readRangeOffsets(runtime)).toEqual({ anchor: 5, focus: 5 });
      expect(window.getSelection()?.anchorOffset).toBe(5);
    } finally {
      dispose();
    }
  });

  it("SessionInputShell.focus() preserves saved caret when browser focus lands at offset 0", () => {
    const shell = createShell();
    const root = mountEditorDiv();
    const other = document.createElement("button");
    document.body.append(other);

    try {
      shell.editor.setRootElement(root);
      shell.setDraft("hello world");
      shell.editor.update(
        () => {
          $selectDetectSpan({ start: 5, end: 5 });
        },
        { discrete: true },
      );

      other.focus();
      window.getSelection()?.removeAllRanges();
      simulateBrowserFocusAtStart(root);

      shell.focus();

      expect(document.activeElement).toBe(root);
      const offsets = shell.editor.getEditorState().read(() => {
        const sel = $getSelection();
        return $isRangeSelection(sel)
          ? { anchor: sel.anchor.offset, focus: sel.focus.offset }
          : null;
      });
      expect(offsets).toEqual({ anchor: 5, focus: 5 });
      expect(window.getSelection()?.anchorOffset).toBe(5);

      shell.focus("end");
      expect(window.getSelection()?.anchorOffset).toBe(11);
    } finally {
      shell.dispose();
    }
  });

  it("keepDraftFocus restores saved caret instead of jumping to offset 0 when toolbar is pressed while unfocused", () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
      platform: "MacIntel",
      maxTouchPoints: 0,
    });
    const { runtime, dispose } = createRuntime();
    const root = mountEditorDiv();
    const button = document.createElement("button");
    document.body.append(button);

    try {
      runtime.editor.setRootElement(root);
      runtime.setDraft("hello world");
      runtime.editor.update(
        () => {
          $selectDetectSpan({ start: 5, end: 5 });
        },
        { discrete: true },
      );

      button.focus();
      window.getSelection()?.removeAllRanges();
      simulateBrowserFocusAtStart(root);

      const preventDefault = vi.fn();
      keepDraftFocus(
        { preventDefault } as unknown as MouseEvent<HTMLButtonElement>,
        runtime.editor,
      );

      expect(preventDefault).toHaveBeenCalledTimes(1);
      expect(document.activeElement).toBe(root);
      expect(readRangeOffsets(runtime)).toEqual({ anchor: 5, focus: 5 });
      expect(window.getSelection()?.anchorOffset).toBe(5);
    } finally {
      dispose();
    }
  });

  it("refreshDraftCaret restores Lexical caret instead of jumping to offset 0 on non-empty drafts", () => {
    const { runtime, dispose } = createRuntime();
    const root = mountEditorDiv();

    try {
      runtime.editor.setRootElement(root);
      runtime.setDraft("hello world");
      root.focus();
      runtime.editor.update(
        () => {
          $selectDetectSpan({ start: 5, end: 5 });
        },
        { discrete: true },
      );

      // Simulate WebKit dropping DOM selection after sibling layout shift.
      window.getSelection()?.removeAllRanges();
      refreshDraftCaret(runtime.editor);

      expect(readRangeOffsets(runtime)).toEqual({ anchor: 5, focus: 5 });
      expect(window.getSelection()?.anchorOffset).toBe(5);

      // Empty draft still establishes a collapsed caret inside the paragraph.
      runtime.setDraft("");
      window.getSelection()?.removeAllRanges();
      refreshDraftCaret(runtime.editor);
      expect(window.getSelection()?.rangeCount).toBe(1);
      expect(root.contains(window.getSelection()?.anchorNode ?? null)).toBe(true);
    } finally {
      dispose();
    }
  });

  it("ComposerContentEditable unmount does not detach an editor already rebound to another host", () => {
    vi.stubGlobal("navigator", {
      userAgent:
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36",
      platform: "MacIntel",
      maxTouchPoints: 0,
    });
    const { runtime, dispose } = createRuntime();
    const containerA = document.createElement("div");
    const containerB = document.createElement("div");
    document.body.append(containerA, containerB);
    const rootA = createRoot(containerA);
    const rootB = createRoot(containerB);

    try {
      act(() => {
        rootA.render(
          createElement(ComposerContentEditable, { editor: runtime.editor, editable: true }),
        );
      });
      const elA = containerA.querySelector("[data-composer-input]");
      expect(runtime.editor.getRootElement()).toBe(elA);

      act(() => {
        rootB.render(
          createElement(ComposerContentEditable, { editor: runtime.editor, editable: true }),
        );
      });
      const elB = containerB.querySelector("[data-composer-input]");
      expect(runtime.editor.getRootElement()).toBe(elB);

      // Unmounting the stale host A must NOT detach editor from live host B.
      act(() => {
        rootA.unmount();
      });
      expect(runtime.editor.getRootElement()).toBe(elB);

      // Unmounting the active owner B detaches cleanly.
      act(() => {
        rootB.unmount();
      });
      expect(runtime.editor.getRootElement()).toBeNull();
    } finally {
      dispose();
    }
  });

  it("advancePendingWorkspaceBridge holds creating/picked workspace only until sessionWorkspace arrives", () => {
    const ws1 = "ws-1" as WorkspaceId;
    const ws2 = "ws-2" as WorkspaceId;
    const sNew = "session-new" as SessionId;
    const sOld = "session-old" as SessionId;
    const sOther = "session-other" as SessionId;

    // 1. Creation starts on ws1 while sessionId is still undefined.
    const step1 = advancePendingWorkspaceBridge(null, {
      activeTargetWorkspaceId: ws1,
      sessionId: undefined,
      hasSessionWorkspace: false,
    });
    expect(step1.targetWorkspaceId).toBe(ws1);

    // 2. Session opens before workspaceStateStream includes sNew: bridge keeps ws1.
    const step2 = advancePendingWorkspaceBridge(step1.next, {
      activeTargetWorkspaceId: undefined,
      sessionId: sNew,
      hasSessionWorkspace: false,
    });
    expect(step2.targetWorkspaceId).toBe(ws1);

    // 3. Navigating to another session before arrival drops the bridge.
    const step3 = advancePendingWorkspaceBridge(step2.next, {
      activeTargetWorkspaceId: undefined,
      sessionId: sOther,
      hasSessionWorkspace: false,
    });
    expect(step3.targetWorkspaceId).toBeUndefined();
    expect(step3.next).toBeNull();

    // 4. Once sessionWorkspace arrives, bridge clears.
    const step4 = advancePendingWorkspaceBridge(step2.next, {
      activeTargetWorkspaceId: undefined,
      sessionId: sNew,
      hasSessionWorkspace: true,
    });
    expect(step4.targetWorkspaceId).toBeUndefined();
    expect(step4.next).toBeNull();

    // 5. Failed workspace switch staying on sOld clears immediately.
    const switchStart = advancePendingWorkspaceBridge(null, {
      activeTargetWorkspaceId: ws2,
      sessionId: sOld,
      hasSessionWorkspace: false,
    });
    const switchFailed = advancePendingWorkspaceBridge(switchStart.next, {
      activeTargetWorkspaceId: undefined,
      sessionId: sOld,
      hasSessionWorkspace: false,
    });
    expect(switchFailed.targetWorkspaceId).toBeUndefined();
    expect(switchFailed.next).toBeNull();
  });
});
