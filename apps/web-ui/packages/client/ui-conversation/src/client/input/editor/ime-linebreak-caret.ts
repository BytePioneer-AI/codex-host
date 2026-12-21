/**
 * Guard single-line IME commits immediately before a LineBreakNode (`<br>`) or
 * block boundary against caret drift onto the following line.
 *
 * On Windows WebView2 with third-party IMEs (e.g. Sogou IME), committing CJK
 * text on a Shift+Enter blank line (`A<br>B<br>|<br>C`) can leave the browser
 * DOM selection on the following `<br>` (`(<br>, 0)`) or past it on the next
 * line (`(p, brIndex + 1)` / `(nextText, 0)`). Lexical 0.49's
 * `$internalResolveSelectionPoint` resolves bare `(<br>, 0)` to `index + 1`
 * (after `<br>`), jumping the caret to `|C` and bypassing
 * `$updateSelectedTextFromDOM` cleanup of the composed TextNode.
 */
import type { LexicalEditor, NodeKey, Point, TextNode } from "lexical";
import {
  $addUpdateTag,
  $createRangeSelectionFromDom,
  $getNodeByKey,
  $getSelection,
  $isElementNode,
  $isLineBreakNode,
  $isRangeSelection,
  $isTextNode,
  $setCompositionKey,
  COMMAND_PRIORITY_HIGH,
  COMPOSITION_END_COMMAND,
  COMPOSITION_END_TAG,
  SELECTION_CHANGE_COMMAND,
} from "lexical";
import { mergeRegister } from "@lexical/utils";

/** Chromium/WebView2 synthetic composition placeholder inserted by Lexical. */
const ZERO_WIDTH_SPACE = "\u200b";
/** Bounded window to absorb a browser-queued trailing selectionchange right after compositionend. */
const POST_COMMIT_GUARD_MS = 80;

interface PostCommitGuard {
  readonly nodeKey: NodeKey;
  readonly expectedOffset: number;
  readonly textSnapshot: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

/** True when `node` sits directly before a `<br>` (LineBreakNode) or at the end of a non-final block. */
function $hasFollowingLineBoundary(node: TextNode): boolean {
  const next = node.getNextSibling();
  if ($isLineBreakNode(next)) return true;
  if (next !== null) return false;
  const parent = node.getParent();
  return $isElementNode(parent) && $isElementNode(parent.getNextSibling());
}

/**
 * True when a collapsed selection point drifted from the end of `composedNode`
 * onto the immediately following `<br>` boundary or the start of the next line.
 */
function $isDriftedAcrossFollowingLineBoundary(composedNode: TextNode, point: Point): boolean {
  const parent = composedNode.getParent();
  if (!$isElementNode(parent)) return false;

  const next = composedNode.getNextSibling();
  if ($isLineBreakNode(next)) {
    const lbIndex = next.getIndexWithinParent();
    // Element boundary right before `<br>` (`(p, lbIndex)`) or right after `<br>`
    // (`(p, lbIndex + 1)` — the exact result of resolving `(<br>, 0)` in Lexical).
    if (
      point.type === "element" &&
      point.key === parent.getKey() &&
      (point.offset === lbIndex || point.offset === lbIndex + 1)
    ) {
      return true;
    }
    const afterLb = next.getNextSibling();
    if (afterLb !== null && point.offset === 0 && point.key === afterLb.getKey()) {
      if (point.type === "text" && $isTextNode(afterLb)) return true;
      if (point.type === "element" && $isElementNode(afterLb)) return true;
    }
    return false;
  }

  if (next === null) {
    const nextBlock = parent.getNextSibling();
    if (!$isElementNode(nextBlock)) return false;
    if (point.type === "element" && point.key === nextBlock.getKey() && point.offset === 0) {
      return true;
    }
    const firstInNextBlock = nextBlock.getFirstChild();
    if (
      firstInNextBlock !== null &&
      point.offset === 0 &&
      point.key === firstInNextBlock.getKey()
    ) {
      if (point.type === "text" && $isTextNode(firstInNextBlock)) return true;
      if (point.type === "element" && $isElementNode(firstInNextBlock)) return true;
    }
  }
  return false;
}

/**
 * Register the narrow `<br>`-boundary IME caret guard for the composer editor.
 * @param editor - the composer's Lexical editor.
 * @returns unregister disposer.
 */
export function registerLineBreakCompositionCaret(editor: LexicalEditor): () => void {
  let boundRoot: HTMLElement | null = null;
  let pointerEndedComposition = false;
  let pendingPostCommitNodeKey: NodeKey | null = null;
  let postCommitGuard: PostCommitGuard | null = null;

  const clearPostCommitGuard = (): void => {
    if (postCommitGuard !== null) {
      clearTimeout(postCommitGuard.timer);
      postCommitGuard = null;
    }
  };

  const armPostCommitGuard = (
    nodeKey: NodeKey,
    expectedOffset: number,
    textSnapshot: string,
  ): void => {
    clearPostCommitGuard();
    const timer = setTimeout(() => {
      postCommitGuard = null;
    }, POST_COMMIT_GUARD_MS);
    postCommitGuard = { nodeKey, expectedOffset, textSnapshot, timer };
  };

  const onPointerGesture = (): void => {
    clearPostCommitGuard();
    if (editor.isComposing()) {
      pointerEndedComposition = true;
    }
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    // keyCode 229 is the legacy Windows/Chromium IME-composition signal.
    // oxlint-disable-next-line typescript/no-deprecated
    if (event.isComposing || event.keyCode === 229) return;
    clearPostCommitGuard();
  };

  const onCompositionStart = (): void => {
    pointerEndedComposition = false;
    pendingPostCommitNodeKey = null;
    clearPostCommitGuard();
  };

  const onInput = (): void => {
    pointerEndedComposition = false;
  };

  const onBeforeInput = (): void => {
    clearPostCommitGuard();
  };

  const onBlur = (): void => {
    pointerEndedComposition = false;
    pendingPostCommitNodeKey = null;
    clearPostCommitGuard();
  };

  const detach = (): void => {
    if (boundRoot === null) return;
    boundRoot.removeEventListener("pointerdown", onPointerGesture, true);
    boundRoot.removeEventListener("mousedown", onPointerGesture, true);
    boundRoot.removeEventListener("touchstart", onPointerGesture, true);
    boundRoot.removeEventListener("keydown", onKeyDown, true);
    boundRoot.removeEventListener("compositionstart", onCompositionStart, true);
    boundRoot.removeEventListener("input", onInput, true);
    boundRoot.removeEventListener("beforeinput", onBeforeInput, true);
    boundRoot.removeEventListener("blur", onBlur, true);
    boundRoot = null;
  };

  return mergeRegister(
    editor.registerRootListener((root) => {
      detach();
      pointerEndedComposition = false;
      pendingPostCommitNodeKey = null;
      clearPostCommitGuard();
      boundRoot = root;
      if (root === null) return;
      root.addEventListener("pointerdown", onPointerGesture, true);
      root.addEventListener("mousedown", onPointerGesture, true);
      root.addEventListener("touchstart", onPointerGesture, true);
      root.addEventListener("keydown", onKeyDown, true);
      root.addEventListener("compositionstart", onCompositionStart, true);
      root.addEventListener("input", onInput, true);
      root.addEventListener("beforeinput", onBeforeInput, true);
      root.addEventListener("blur", onBlur, true);
    }),
    editor.registerCommand(
      COMPOSITION_END_COMMAND,
      (event) => {
        const endedByPointer = pointerEndedComposition;
        pointerEndedComposition = false;
        pendingPostCommitNodeKey = null;

        const data = event.data;
        if (typeof data !== "string" || data.length === 0 || /[\r\n]/u.test(data)) {
          return false;
        }
        const compositionKey = editor._compositionKey;
        if (compositionKey === null) return false;
        const composedNode = $getNodeByKey(compositionKey);
        if (
          !$isTextNode(composedNode) ||
          !composedNode.isAttached() ||
          composedNode.getType() !== "text" ||
          !composedNode.isSimpleText() ||
          composedNode.isToken() ||
          composedNode.isSegmented()
        ) {
          return false;
        }
        if (!$hasFollowingLineBoundary(composedNode)) {
          return false;
        }

        // If the user ended composition by clicking elsewhere, never pull the caret back;
        // still clean any synthetic zero-width composition placeholder left in composedNode.
        if (endedByPointer) {
          const current = composedNode.getTextContent();
          if (current.includes(ZERO_WIDTH_SPACE)) {
            const cleaned = current.replaceAll(ZERO_WIDTH_SPACE, "");
            if (cleaned.length > 0) composedNode.setTextContent(cleaned);
            else composedNode.remove();
          }
          return false;
        }

        const selection = $getSelection();
        const lexicalDrifted =
          $isRangeSelection(selection) &&
          selection.isCollapsed() &&
          $isDriftedAcrossFollowingLineBoundary(composedNode, selection.anchor);
        // When `input` and `compositionend` fire in the same task, Lexical reuses the pending
        // uncommitted EditorState selection without re-reading DOM selection until
        // `$updateSelectedTextFromDOM` inspects the live DOM selection. Check the live DOM
        // selection too so we catch `<br>`/next-line drift in both same-task and cross-task flows.
        let domDrifted = false;
        if (!lexicalDrifted) {
          const domSelection = editor.getRootElement()?.ownerDocument.getSelection() ?? null;
          if (domSelection !== null && domSelection.rangeCount > 0 && domSelection.isCollapsed) {
            const domRangeSelection = $createRangeSelectionFromDom(domSelection, editor);
            domDrifted =
              domRangeSelection !== null &&
              domRangeSelection.isCollapsed() &&
              $isDriftedAcrossFollowingLineBoundary(composedNode, domRangeSelection.anchor);
          }
        }
        if (lexicalDrifted || domDrifted) {
          const domEl = editor.getElementByKey(composedNode.getKey());
          const cleanDomText = domEl?.textContent?.replaceAll(ZERO_WIDTH_SPACE, "") ?? "";
          const cleanModelText = composedNode.getTextContent().replaceAll(ZERO_WIDTH_SPACE, "");
          const nextText =
            cleanDomText.length > 0
              ? cleanDomText
              : cleanModelText.length > 0
                ? cleanModelText
                : data;

          if (composedNode.getTextContent() !== nextText) {
            composedNode.setTextContent(nextText);
          }
          const nextOffset = nextText.length;
          const repaired = composedNode.select(nextOffset, nextOffset);
          repaired.dirty = true;
          $setCompositionKey(null);
          editor._inputState.compositionPhase = "idle";
          $addUpdateTag(COMPOSITION_END_TAG);
          armPostCommitGuard(composedNode.getKey(), nextOffset, nextText);
          return true;
        }

        // Selection stayed inside composedNode during compositionend; arm a short post-commit
        // guard once Lexical finishes committing in case a trailing selectionchange drifts past `<br>`.
        pendingPostCommitNodeKey = composedNode.getKey();
        return false;
      },
      COMMAND_PRIORITY_HIGH,
    ),
    editor.registerUpdateListener(({ editorState, tags }) => {
      if (pendingPostCommitNodeKey === null) return;
      if (!tags.has(COMPOSITION_END_TAG)) return;
      const nodeKey = pendingPostCommitNodeKey;
      pendingPostCommitNodeKey = null;
      editorState.read(() => {
        const node = $getNodeByKey(nodeKey);
        const selection = $getSelection();
        if (
          !$isTextNode(node) ||
          !node.isAttached() ||
          !$isRangeSelection(selection) ||
          !selection.isCollapsed() ||
          selection.anchor.type !== "text" ||
          selection.anchor.key !== nodeKey ||
          selection.anchor.offset !== node.getTextContentSize() ||
          !$hasFollowingLineBoundary(node)
        ) {
          return;
        }
        armPostCommitGuard(nodeKey, selection.anchor.offset, node.getTextContent());
      });
    }),
    editor.registerCommand(
      SELECTION_CHANGE_COMMAND,
      () => {
        if (postCommitGuard === null) return false;
        const guard = postCommitGuard;
        const node = $getNodeByKey(guard.nodeKey);
        if (
          !$isTextNode(node) ||
          !node.isAttached() ||
          node.getTextContent() !== guard.textSnapshot
        ) {
          clearPostCommitGuard();
          return false;
        }
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
          clearPostCommitGuard();
          return false;
        }
        if (
          selection.anchor.type === "text" &&
          selection.anchor.key === guard.nodeKey &&
          selection.anchor.offset === guard.expectedOffset
        ) {
          return false;
        }
        if ($isDriftedAcrossFollowingLineBoundary(node, selection.anchor)) {
          const repaired = node.select(guard.expectedOffset, guard.expectedOffset);
          repaired.dirty = true;
          return false;
        }
        clearPostCommitGuard();
        return false;
      },
      COMMAND_PRIORITY_HIGH,
    ),
    () => {
      detach();
      clearPostCommitGuard();
      pointerEndedComposition = false;
      pendingPostCommitNodeKey = null;
    },
  );
}
