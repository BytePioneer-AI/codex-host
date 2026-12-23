/**
 * Preserve the native DOM selection across `compositionstart` when an IME
 * replaces a non-collapsed range inside a single plain TextNode.
 *
 * Lexical's default `$handleCompositionStart` triggers
 * `CONTROLLED_TEXT_INSERTION_COMMAND(COMPOSITION_START_CHAR)` whenever
 * `!selection.isCollapsed()` (or within 30ms of keydown), immediately deleting
 * the N selected characters and inserting a 1-character `\u200b` placeholder
 * before the browser commits its first `SetComposition` update. On Windows
 * Chromium/WebView2 with TSF IMEs (Microsoft Pinyin, Sogou, etc.), the IME
 * still tracks the original pre-composition selection length/bounds and applies
 * its replacement over the already-shortened text, swallowing characters
 * immediately following the selection.
 *
 * For a non-collapsed selection fully contained in one plain, editable TextNode
 * whose DOM selection lives inside the same DOM Text node, Chromium can replace
 * the selection natively during `insertCompositionText` without mutating the
 * DOM or collapsing the selection during `compositionstart`.
 */
import type { LexicalEditor, TextNode } from "lexical";
import {
  $addUpdateTag,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  $setCompositionKey,
  COMMAND_PRIORITY_HIGH,
  COMPOSITION_START_COMMAND,
  COMPOSITION_START_TAG,
  SKIP_DOM_SELECTION_TAG,
} from "lexical";

/**
 * Only enable native-selection preservation on desktop Chromium/WebView2-like
 * engines. Firefox, Safari/WebKit, iOS, and Android keep Lexical's existing
 * `COMPOSITION_START_CHAR` heuristics because those engines have distinct
 * composition lifecycle quirks handled upstream by Lexical.
 */
export function shouldPreserveSelectionOnCompositionStart(userAgent?: string): boolean {
  const ua = userAgent ?? (typeof navigator !== "undefined" ? navigator.userAgent : "");
  if (ua === "") return true;
  if (/Firefox|Android|iPhone|iPad|iPod/i.test(ua)) return false;
  const isSafariOnly = /AppleWebKit/i.test(ua) && !/Chrome|Chromium|Edg|jsdom/i.test(ua);
  return !isSafariOnly;
}

/** Resolve the single DOM Text node backing a plain Lexical TextNode. */
function getBackingDomTextNode(editor: LexicalEditor, node: TextNode): Text | null {
  const element = editor.getElementByKey(node.getKey());
  if (element === null) return null;
  const firstChild = element.firstChild;
  if (firstChild !== null && firstChild.nodeType === Node.TEXT_NODE) {
    return firstChild as Text;
  }
  return null;
}

/**
 * Register the single-TextNode non-collapsed selection composition guard.
 * @param editor - the composer's Lexical editor.
 * @param userAgent - optional UA override for deterministic unit testing.
 * @returns unregister disposer.
 */
export function registerSelectionCompositionGuard(
  editor: LexicalEditor,
  userAgent?: string,
): () => void {
  return editor.registerCommand(
    COMPOSITION_START_COMMAND,
    () => {
      if (!shouldPreserveSelectionOnCompositionStart(userAgent)) return false;
      if (editor.isComposing()) return false;

      const selection = $getSelection();
      if (!$isRangeSelection(selection) || selection.isCollapsed()) return false;

      const { anchor, focus } = selection;
      if (anchor.key !== focus.key || anchor.type !== "text" || focus.type !== "text") {
        return false;
      }

      const node = anchor.getNode();
      if (
        !$isTextNode(node) ||
        !node.isAttached() ||
        node.getType() !== "text" ||
        !node.isSimpleText() ||
        node.isToken() ||
        node.isSegmented()
      ) {
        return false;
      }

      if (node.getFormat() !== selection.format || node.getStyle() !== selection.style) {
        return false;
      }

      const start = Math.min(anchor.offset, focus.offset);
      const end = Math.max(anchor.offset, focus.offset);
      if (start === 0 && !node.canInsertTextBefore()) return false;
      if (end === node.getTextContentSize() && !node.canInsertTextAfter()) return false;

      const root = editor.getRootElement();
      const domSelection = root?.ownerDocument.getSelection() ?? null;
      const domTextNode = getBackingDomTextNode(editor, node);
      if (
        domSelection === null ||
        domSelection.rangeCount === 0 ||
        domSelection.isCollapsed ||
        domTextNode === null
      ) {
        return false;
      }
      const domRange = domSelection.getRangeAt(0);
      if (domRange.startContainer !== domTextNode || domRange.endContainer !== domTextNode) {
        return false;
      }

      // Mirror Lexical's `$handleCompositionStart` state setup without deleting
      // the selected text or injecting `\u200b` into the DOM.
      editor._inputState.compositionPhase = "composing";
      editor._inputState.hadOrphanedCompositionEvents = false;
      $setCompositionKey(anchor.key);
      $addUpdateTag(COMPOSITION_START_TAG);
      $addUpdateTag(SKIP_DOM_SELECTION_TAG);
      return true;
    },
    COMMAND_PRIORITY_HIGH,
  );
}
