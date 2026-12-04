/** DOM and keymap bindings installed by the InputBar's existing effects. */
import type { MouseEvent, MutableRefObject, RefObject } from "react";
import type { BaseSelection, LexicalEditor } from "lexical";
import {
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $onUpdate,
  $setSelection,
  SKIP_SCROLL_INTO_VIEW_TAG,
} from "lexical";
import type { ComposerKeyboard } from "../../contract/draft-editor.ts";
import type { ComposerPrimaryAction } from "../../contract/input.ts";
import type { ComposerBarProps } from "../../contract/slots.ts";
import type { BusyEnterBehavior } from "../../contract/composer-submission.ts";
import { shouldAutoFocusTextInput } from "@deepseek-ai/dsh-client-ui-primitives";
import { resolveSubmitMode } from "../submission-policy.ts";
import { registerComposerKeymap } from "./keymap.ts";

interface DraftViewGate {
  locked: boolean;
  canPasteText: boolean;
  machineBusy: boolean;
  primaryAction: ComposerPrimaryAction | undefined;
  canSteerQueue: boolean;
  running: boolean;
  steeringAvailable: boolean;
  busyEnter: BusyEnterBehavior;
  intakeFiles: (files: readonly File[], directories?: ReadonlySet<File>) => void;
  uploadsFailed: boolean;
  showToast: (text: string) => void;
  t: ComposerBarProps["t"];
  canAcceptDrop: boolean;
}

/**
 * Reveal the DOM selection within the draft's own scrollport.
 * @param scrollRef - the InputBar-owned scrollport reference.
 */
export function revealDraftSelection(scrollRef: RefObject<HTMLDivElement>): void {
  const scrollEl = scrollRef.current;
  if (scrollEl === null || scrollEl.scrollHeight <= scrollEl.clientHeight) return;
  const selection = window.getSelection();
  if (selection === null || selection.rangeCount === 0) return;
  const range = selection.getRangeAt(0);
  let rect = range.getBoundingClientRect();
  if (rect.height === 0 && rect.width === 0) {
    // A collapsed caret at an empty line reports a zero rect in some
    // engines; the anchor's element box is the line the caret sits on.
    const anchor = selection.anchorNode;
    const el = anchor instanceof HTMLElement ? anchor : anchor?.parentElement;
    if (el === undefined || el === null) return;
    rect = el.getBoundingClientRect();
  }
  const box = scrollEl.getBoundingClientRect();
  if (rect.bottom > box.bottom) scrollEl.scrollTop += rect.bottom - box.bottom;
  else if (rect.top < box.top) scrollEl.scrollTop -= box.top - rect.top;
}

function $hasValidSelection(selection: BaseSelection): boolean {
  if ($isRangeSelection(selection)) {
    return (
      $getNodeByKey(selection.anchor.key) !== null && $getNodeByKey(selection.focus.key) !== null
    );
  }
  return selection.getNodes().length > 0;
}

function $restoreOrSelectEnd(savedSelection: BaseSelection | null, placement?: "end"): void {
  if (placement === "end") {
    const root = $getRoot();
    if (root.getChildrenSize() !== 0) root.selectEnd();
    return;
  }
  if (savedSelection !== null && $hasValidSelection(savedSelection)) {
    $setSelection(savedSelection.clone());
    return;
  }
  const root = $getRoot();
  if (root.getChildrenSize() !== 0) root.selectEnd();
}

/**
 * Focus the borrowed editor and reveal its restored selection without letting
 * native DOM focus reset the caret to offset 0.
 * @param editor - the Session-owned editor.
 * @param revealSelection - optional callback run after Lexical restores the selection.
 * @param placement - pass `"end"` to force the caret to the end of the draft.
 */
export function focusDraftEditor(
  editor: LexicalEditor,
  revealSelection?: () => void,
  placement?: "end",
): void {
  const root = editor.getRootElement();
  if (root === null) return;
  const doc = root.ownerDocument;
  const alreadyFocused = root.contains(doc.activeElement);
  if (alreadyFocused && editor.isComposing()) return;
  if (editor._updating) {
    const liveSelection = placement === "end" ? null : ($getSelection()?.clone() ?? null);
    if (!alreadyFocused) root.focus({ preventScroll: true });
    $restoreOrSelectEnd(liveSelection, placement);
    if (revealSelection !== undefined) $onUpdate(revealSelection);
    return;
  }
  // Capture Lexical's saved selection BEFORE calling native root.focus():
  // focusing an unfocused contenteditable synchronously places the browser's
  // native DOM caret at offset 0, which a plain editor.focus() would adopt and
  // jump the caret to the start of the draft.
  const savedSelection =
    placement === "end"
      ? null
      : editor.getEditorState().read(() => $getSelection()?.clone() ?? null);
  if (!alreadyFocused) {
    // preventScroll keeps the conversation scrollport still; focusing before
    // the update also lets preserveExternalSelection allow DOM selection sync.
    root.focus({ preventScroll: true });
  }
  editor.update(
    () => {
      $restoreOrSelectEnd(savedSelection, placement);
    },
    {
      discrete: true,
      tag: SKIP_SCROLL_INTO_VIEW_TAG,
      ...(revealSelection === undefined ? {} : { onUpdate: revealSelection }),
    },
  );
}

/**
 * Re-apply a live collapsed DOM selection inside the focused editor so WebKit
 * recomputes and repaints the caret after sibling layout shifts (e.g. mounting
 * or collapsing the attachment rail above the draft).
 * @param editor - the Session-owned editor.
 */
export function refreshDraftCaret(editor: LexicalEditor): void {
  const root = editor.getRootElement();
  if (root === null || editor.isComposing()) return;
  const doc = root.ownerDocument;
  if (doc.activeElement !== root && !root.contains(doc.activeElement)) return;
  const selection = doc.defaultView?.getSelection();
  if (selection === null || selection === undefined) return;
  if (selection.rangeCount > 0) {
    if (!selection.isCollapsed) return;
    const range = selection.getRangeAt(0).cloneRange();
    if (root.contains(range.startContainer) && root.contains(range.endContainer)) {
      selection.removeAllRanges();
      selection.addRange(range);
      return;
    }
  }
  const savedSelection = editor.getEditorState().read(() => $getSelection()?.clone() ?? null);
  editor.update(
    () => {
      $restoreOrSelectEnd(savedSelection);
    },
    { discrete: true, tag: SKIP_SCROLL_INTO_VIEW_TAG },
  );
}

/**
 * Forward wheel movement at the draft's edge to its conversation scrollport.
 * @param scrollRef - the InputBar-owned scrollport reference.
 * @returns the listener cleanup, or undefined when the element is absent.
 */
export function installDraftWheel(scrollRef: RefObject<HTMLDivElement>): (() => void) | undefined {
  const el = scrollRef.current;
  if (el === null) return;
  const onWheel = (e: WheelEvent): void => {
    const host = el.closest("[data-conversation-scroll]");
    if (!(host instanceof HTMLElement) || e.deltaY === 0) return;
    const atTop = el.scrollTop <= 0;
    const atEnd = el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
    if ((e.deltaY < 0 && !atTop) || (e.deltaY > 0 && !atEnd)) return;
    e.preventDefault();
    host.scrollTop += e.deltaY;
  };
  el.addEventListener("wheel", onWheel, { passive: false });
  return () => {
    el.removeEventListener("wheel", onWheel);
  };
}

/**
 * Bind this view's file dialog through the existing keyboard face.
 * @param keyboard - the Session-owned composer operations.
 * @param gate - live intake availability retained by InputBar.
 * @param fileInputRef - the view's native file input.
 * @returns the picker unbind disposer.
 */
export function installDraftFilePicker(
  keyboard: ComposerKeyboard,
  gate: MutableRefObject<Pick<DraftViewGate, "canAcceptDrop">>,
  fileInputRef: RefObject<HTMLInputElement>,
): () => void {
  return keyboard.bindFilePicker({
    available: () => gate.current.canAcceptDrop && fileInputRef.current !== null,
    open: () => {
      fileInputRef.current?.click();
    },
  });
}

/**
 * Bind editor gestures to the view's live guards and Session operations.
 * @param editor - the borrowed Session-owned editor.
 * @param keyboard - the existing composer keyboard operations.
 * @param gate - live view values read by the installed handlers.
 * @returns the keymap disposer.
 */
export function installDraftKeymap(
  editor: LexicalEditor,
  keyboard: ComposerKeyboard,
  gate: MutableRefObject<DraftViewGate>,
): () => void {
  return registerComposerKeymap(editor, {
    arbitrate: (key, composing) =>
      key === "enter" && gate.current.primaryAction !== undefined
        ? "pass"
        : keyboard.arbitrate(key, composing),
    space: () => {
      if (gate.current.machineBusy || gate.current.locked) return false;
      return keyboard.space();
    },
    dismissPopup: () => {
      keyboard.dismissPopup();
    },
    canSubmit: () =>
      !gate.current.locked &&
      !gate.current.machineBusy &&
      gate.current.primaryAction?.disabled !== true,
    submit: (accelerated) => {
      const g = gate.current;
      if (g.uploadsFailed) {
        g.showToast(g.t("file.retryOrRemove"));
        return;
      }
      if (g.primaryAction !== undefined) {
        g.primaryAction.run();
        return;
      }
      // Empty-draft accelerated Enter acts on the queue instead of the
      // (empty) draft: the machine rejects empty drafts, so the gesture
      // steers every still-pending queued message into the running turn.
      if (accelerated && g.canSteerQueue) {
        keyboard.steerQueue();
        return;
      }
      keyboard.submit(
        resolveSubmitMode(
          g.busyEnter,
          g.running,
          accelerated ? "accelerated" : "enter",
          g.steeringAvailable,
        ),
        "enter",
      );
    },
    intakeFiles: (files, directories) => {
      gate.current.intakeFiles(files, directories);
    },
    pasteText: (text) => {
      if (gate.current.machineBusy || !gate.current.canPasteText) return;
      keyboard.paste(text);
    },
  });
}

/**
 * Blur an active inline annotation note editor before a primary send press so
 * its existing blur handler commits the edited comment synchronously before
 * click-time submission, including on touch browsers where tapping a button may
 * not blur a focused textarea.
 * @param doc - the button's owning document.
 * @returns whether an active annotation textarea was blurred.
 */
export function blurActiveAnnotationEditor(doc: Document): boolean {
  const active = doc.activeElement;
  const TextArea = doc.defaultView?.HTMLTextAreaElement ?? globalThis.HTMLTextAreaElement;
  if (
    TextArea !== undefined &&
    active instanceof TextArea &&
    active.closest("[data-composer-annotations]") !== null
  ) {
    active.blur();
    return true;
  }
  return false;
}

/**
 * Blur the borrowed editor when it (or a descendant inside it) currently holds
 * DOM focus, leaving focus on unrelated controls untouched.
 * @param editor - the borrowed editor, absent in the inert view.
 * @returns whether editor focus was cleared.
 */
export function blurDraftEditor(editor: LexicalEditor | null): boolean {
  const root = editor?.getRootElement() ?? null;
  if (root === null) return false;
  const active = root.ownerDocument.activeElement;
  if (active === null || !root.contains(active)) return false;
  if (typeof (active as HTMLElement).blur === "function") {
    (active as HTMLElement).blur();
  } else {
    root.blur();
  }
  return true;
}

/**
 * Keep a toolbar press from moving focus away from the draft on devices that
 * allow automatic text-input focus. On touch devices and narrow coarse-pointer
 * viewports, toolbar presses neither cancel mousedown nor focus the editor so
 * they do not preserve residual focus or raise the on-screen keyboard.
 * @param event - the toolbar button's mouse event.
 * @param editor - the borrowed editor, absent in the inert view.
 */
export function keepDraftFocus(
  event: MouseEvent<HTMLButtonElement>,
  editor: LexicalEditor | null,
): void {
  if (!shouldAutoFocusTextInput()) return;
  event.preventDefault();
  if (editor === null) return;
  const root = editor.getRootElement();
  if (root === null || root.contains(root.ownerDocument.activeElement)) return;
  focusDraftEditor(editor);
}
