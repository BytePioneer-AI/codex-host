/**
 * Composer keymap over the Lexical command layer: menu arbitration
 * (arrows/escape/enter), space adjudication, the Enter submit gesture, and
 * paste routing. Registered at CRITICAL priority so it decides before
 * @lexical/plain-text's own Enter/paste defaults; a handler returning false
 * falls through to those defaults (Shift+Enter's line break, ordinary
 * spaces, text paste the bar routes itself).
 *
 * IME guard: a composition-closing Enter/Space must not submit or adjudicate.
 * KeyboardEvent.isComposing covers most engines; Safari delivers the closing
 * keydown AFTER compositionend, so a root-element composition watch holds the
 * guard for 10ms more (the old textarea's proven window); keyCode
 * 229 is the legacy signal engines emit without isComposing.
 * The root's composition attribute suppresses placeholders until both the
 * native composition and the editor's final text reconciliation finish.
 */
import type { LexicalEditor } from "lexical";
import {
  $createRangeSelectionFromDom,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  COMMAND_PRIORITY_CRITICAL,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_LEFT_COMMAND,
  KEY_ARROW_RIGHT_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_DOWN_COMMAND,
  KEY_ENTER_COMMAND,
  KEY_ESCAPE_COMMAND,
  KEY_SPACE_COMMAND,
  KEY_TAB_COMMAND,
  PASTE_COMMAND,
} from "lexical";
import { mergeRegister } from "@lexical/utils";
import { hasCoarsePrimaryPointer } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArbitrateKey, ArbitrateOutcome } from "../../contract/draft-editor.ts";
import type { DroppedDirectories } from "../../contract/slots.ts";
import { clipboardFiles } from "../file-intake.ts";
import { $composerLayout, $detectOffsetOfPoint } from "./projection.ts";

/** The bar-supplied behavior behind each intercepted gesture. */
export interface ComposerKeymapHandlers {
  /** Keyboard arbitration while the menu is open ('pass' when no pipeline). */
  arbitrate(key: ArbitrateKey, composing: boolean): ArbitrateOutcome;
  /** Inline suggestion gesture; true = the keystroke was consumed. */
  suggestionKey?(key: "Tab" | "Escape"): boolean;
  /** Space adjudication; true = a claim was applied — the keystroke is consumed. */
  space(): boolean;
  /** Dismiss the popupSelect shell (Escape layering: an open overlay closes first). */
  dismissPopup(): void;
  /** Replace the draft with an adjacent recalled prompt when recall applies; true = the arrow is consumed. */
  recallHistory(direction: "older" | "newer"): boolean;
  /** Whether Enter may submit right now (locked/busy states refuse). */
  canSubmit(): boolean;
  /** Plain Enter submits; exactly Ctrl+Enter or Cmd+Enter selects accelerated delivery. */
  submit(accelerated: boolean): void;
  /**
   * Pasted files with directory metadata supplied by the clipboard entry API.
   * @param files - browser files in clipboard order.
   * @param directories - known directory members; absent when no entry identifies a directory.
   */
  intakeFiles(files: readonly File[], directories?: DroppedDirectories): void;
  /** Pasted plain text (sanitized insertion through the shell). */
  pasteText(text: string): void;
}

/** Composition state a keydown can trust (see the module doc's Safari note). */
function isComposingEvent(event: KeyboardEvent, recentlyComposing: () => boolean): boolean {
  // keyCode 229 is the legacy IME-composition signal engines emit without isComposing.
  // oxlint-disable-next-line typescript/no-deprecated
  return event.isComposing || event.keyCode === 229 || recentlyComposing();
}

function isApplePlatform(): boolean {
  return typeof navigator !== "undefined" && /Mac|iPod|iPhone|iPad/.test(navigator.platform);
}

/**
 * Whether the collapsed browser caret sits at the end of the draft. Must run
 * inside an editor update. The DOM selection is mapped directly because
 * Lexical's own selection lags a native caret move until the next
 * selectionchange.
 */
function $caretAtDraftEnd(editor: LexicalEditor): boolean {
  const domSelection = editor.getRootElement()?.ownerDocument.getSelection() ?? null;
  if (domSelection === null || domSelection.rangeCount === 0 || !domSelection.isCollapsed)
    return false;
  const point = $createRangeSelectionFromDom(domSelection, editor)?.focus;
  if (point === undefined) return false;
  const layout = $composerLayout();
  return $detectOffsetOfPoint(layout, point) === layout.detectLength;
}

/**
 * Move the caret to the start or end of its visual line for Home or End, with
 * Shift extending the selection. Apple key bindings map Home and End to
 * scrolling the document, which in the composer scrolls the conversation
 * instead of moving the caret; other platforms already move to the line
 * boundary.
 */
function moveToLineBoundary(
  editor: LexicalEditor,
  event: KeyboardEvent,
  recentlyComposing: () => boolean,
): boolean {
  if (event.key !== "Home" && event.key !== "End") return false;
  if (
    !isApplePlatform() ||
    event.ctrlKey ||
    event.metaKey ||
    event.altKey ||
    isComposingEvent(event, recentlyComposing)
  )
    return false;
  const root = editor.getRootElement();
  if (root === null) return false;
  const selection = root.ownerDocument.getSelection();
  if (selection === null) return false;
  event.preventDefault();
  selection.modify(
    event.shiftKey ? "extend" : "move",
    event.key === "Home" ? "backward" : "forward",
    "lineboundary",
  );
  return true;
}

/**
 * Register the composer keymap on one editor.
 * @param editor - the shell-owned editor.
 * @param handlers - bar-supplied behavior.
 * @returns the unregister disposer.
 */
export function registerComposerKeymap(
  editor: LexicalEditor,
  handlers: ComposerKeymapHandlers,
): () => void {
  // Composition watch: true through composition and for one tick after
  // compositionend (Safari's late closing keydown). The listener rides the
  // root element and re-arms on root swaps.
  let composing = false;
  let composingUntil = 0;
  let disposed = false;
  let rootElement: HTMLElement | null = null;
  const syncComposition = (): void => {
    if (disposed) return;
    rootElement?.toggleAttribute("data-composer-composing", composing || editor.isComposing());
  };
  const onCompositionStart = (): void => {
    composing = true;
    syncComposition();
  };
  const onCompositionEnd = (): void => {
    composing = false;
    composingUntil = Date.now() + 10;
    // Defer attribute sync by one microtask without scheduling a synthetic editor.update();
    // real document updates already trigger syncComposition via registerUpdateListener, and
    // empty cancellations still clear the attribute once compositionend finishes.
    queueMicrotask(syncComposition);
  };
  const recentlyComposing = (): boolean => composing || Date.now() < composingUntil;
  const suggestionKey = (event: KeyboardEvent | null, key: "Tab" | "Escape"): boolean => {
    if (
      event === null ||
      event.defaultPrevented ||
      event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      isComposingEvent(event, recentlyComposing) ||
      !handlers.suggestionKey?.(key)
    )
      return false;
    event.preventDefault();
    return true;
  };

  const arrow =
    (key: ArbitrateKey) =>
    (event: KeyboardEvent | null): boolean => {
      const inComposition = event !== null && isComposingEvent(event, recentlyComposing);
      if (handlers.arbitrate(key, inComposition) !== "pass") {
        event?.preventDefault();
        return true;
      }
      return false;
    };

  // An unmodified arrow the menu passes may recall prompts only with
  // the caret at the draft end; the handler decides whether recall applies.
  const history =
    (key: "up" | "down") =>
    (event: KeyboardEvent | null): boolean => {
      if (arrow(key)(event)) return true;
      if (
        event === null ||
        isComposingEvent(event, recentlyComposing) ||
        event.shiftKey ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      )
        return false;
      if (!$caretAtDraftEnd(editor)) return false;
      if (!handlers.recallHistory(key === "up" ? "older" : "newer")) return false;
      event.preventDefault();
      return true;
    };

  return mergeRegister(
    () => {
      disposed = true;
    },
    editor.registerRootListener((root, prevRoot) => {
      prevRoot?.removeEventListener("compositionstart", onCompositionStart);
      prevRoot?.removeEventListener("compositionend", onCompositionEnd);
      prevRoot?.removeAttribute("data-composer-composing");
      composing = false;
      composingUntil = 0;
      rootElement = root;
      root?.addEventListener("compositionstart", onCompositionStart);
      root?.addEventListener("compositionend", onCompositionEnd);
      syncComposition();
    }),
    editor.registerCommand(
      KEY_DOWN_COMMAND,
      (event) => moveToLineBoundary(editor, event, recentlyComposing),
      COMMAND_PRIORITY_CRITICAL,
    ),
    editor.registerUpdateListener(syncComposition),
    editor.registerCommand(KEY_ARROW_UP_COMMAND, history("up"), COMMAND_PRIORITY_CRITICAL),
    editor.registerCommand(KEY_ARROW_DOWN_COMMAND, history("down"), COMMAND_PRIORITY_CRITICAL),
    editor.registerCommand(
      KEY_ARROW_RIGHT_COMMAND,
      (event) => {
        const atTokenEnd = editor.getEditorState().read(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
          const anchor = selection.anchor;
          const node = anchor.getNode();
          if (!$isTextNode(node)) return true;
          const nextChar = node.getTextContent().charAt(anchor.offset);
          return nextChar === "" || /\s/u.test(nextChar);
        });
        return atTokenEnd ? arrow("right")(event) : false;
      },
      COMMAND_PRIORITY_CRITICAL,
    ),
    editor.registerCommand(
      KEY_ARROW_LEFT_COMMAND,
      (event) => {
        const collapsed = editor.getEditorState().read(() => {
          const selection = $getSelection();
          return $isRangeSelection(selection) && selection.isCollapsed();
        });
        return collapsed ? arrow("left")(event) : false;
      },
      COMMAND_PRIORITY_CRITICAL,
    ),
    // Tab settles the highlighted completion and passes without one, keeping
    // native focus traversal; Shift+Tab leaves the menu like Escape whenever it
    // is open, highlight or not, so the two Tab gestures never disagree about
    // consuming the draft.
    editor.registerCommand(
      KEY_TAB_COMMAND,
      (event) => arrow(event.shiftKey ? "tabBack" : "tab")(event) || suggestionKey(event, "Tab"),
      COMMAND_PRIORITY_CRITICAL,
    ),
    editor.registerCommand(
      KEY_ESCAPE_COMMAND,
      (event) => {
        // Escape layering: an open overlay closes; claimed without an overlay
        // does NOT release (backspacing the token is the only exit gesture).
        handlers.dismissPopup();
        if (
          handlers.arbitrate("escape", isComposingEvent(event, recentlyComposing)) === "consumed"
        ) {
          event.preventDefault();
          return true;
        }
        return suggestionKey(event, "Escape");
      },
      COMMAND_PRIORITY_CRITICAL,
    ),
    editor.registerCommand(
      KEY_SPACE_COMMAND,
      (event) => {
        if (isComposingEvent(event, recentlyComposing)) return false;
        const consumed = handlers.space();
        if (consumed) {
          event.preventDefault(); // claim token already carries the trailing separator
          return true;
        }
        return false;
      },
      COMMAND_PRIORITY_CRITICAL,
    ),
    editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => {
        // Returning true stops Lexical's fallback line break without consuming
        // the DOM event that application shortcuts need.
        if (
          event !== null &&
          (event.altKey ||
            event.getModifierState("AltGraph") ||
            (event.ctrlKey && event.metaKey) ||
            (event.shiftKey && (event.ctrlKey || event.metaKey)))
        )
          return true;
        // Plain Shift+Enter keeps its native line break, including during composition.
        if (event?.shiftKey === true) return false;
        if (event !== null && isComposingEvent(event, recentlyComposing)) {
          // The IME consumes this Enter (candidate pick); neither submit nor
          // break the line. No preventDefault: the browser owns the gesture.
          return true;
        }
        // Menu-open Enter picks the highlight through arbitration; a
        // no-highlight menu passes down to the submit gesture.
        if (handlers.arbitrate("enter", false) !== "pass") {
          event?.preventDefault();
          return true;
        }
        // Mobile soft keyboards have no Shift key, so their Enter (换行) key
        // must insert a line break instead of submitting; the send button
        // stays the submit gesture. Falls through to Lexical's line break,
        // the same path Shift+Enter takes. Hardware modifiers keep submitting.
        if (hasCoarsePrimaryPointer() && event?.ctrlKey !== true && event?.metaKey !== true)
          return false;
        event?.preventDefault();
        if (event?.repeat === true) return true; // held-down Enter must not machine-gun sends
        if (!handlers.canSubmit()) return true;
        handlers.submit(event?.ctrlKey === true || event?.metaKey === true);
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    ),
    editor.registerCommand(
      PASTE_COMMAND,
      (event) => {
        // Duck-typed: the payload union includes InputEvent, and test engines
        // deliver clipboardData on plain events.
        const clipboardData = (event as ClipboardEvent).clipboardData ?? null;
        if (clipboardData === null) return false;
        const { files, directories } = clipboardFiles(clipboardData);
        if (files.length > 0)
          handlers.intakeFiles(files, directories.size === 0 ? undefined : directories);
        const text = clipboardData.getData("text/plain");
        if (text === "") {
          if (files.length === 0) return false;
          event.preventDefault();
          return true;
        }
        event.preventDefault();
        handlers.pasteText(text);
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    ),
  );
}
