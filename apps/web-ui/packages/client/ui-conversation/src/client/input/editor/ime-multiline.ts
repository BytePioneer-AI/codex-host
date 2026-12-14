/** Preserve native multiline composition replacements across DOM mutation reconciliation. */
import type { LexicalEditor, NodeKey } from "lexical";
import {
  $addUpdateTag,
  $createRangeSelection,
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  $setCompositionKey,
  COMMAND_PRIORITY_CRITICAL,
  COMPOSITION_END_COMMAND,
  COMPOSITION_END_TAG,
  INPUT_COMMAND,
} from "lexical";
import { mergeRegister } from "@lexical/utils";
import { $composerLayout, $detectOffsetOfPoint } from "./projection.ts";
import { $replaceDetectSpanWithText } from "./span-map.ts";

interface Replacement {
  readonly key: NodeKey;
  readonly original: string;
  readonly start: number;
  readonly end: number;
  readonly text: string;
  /** All other segments must still match: never restore an obsolete document snapshot. */
  readonly outside: string;
  readonly rootChildren: readonly Node[];
  readonly parentDOM: HTMLElement;
  readonly parentChildren: readonly Node[];
}

/** A text node may change during native composition; every other segment must remain intact. */
function $outsideSignature(key: NodeKey): string {
  return JSON.stringify(
    $composerLayout()
      .segments.filter((segment) => segment.node?.getKey() !== key)
      .map((segment) => [
        segment.kind,
        segment.node?.getKey(),
        segment.node?.getTextContent(),
        segment.gapBetween,
      ]),
  );
}

/**
 * Register a narrow bridge for multiline composition replacing part of one plain TextNode.
 * Capture the model range before Android moves that node into the last native paragraph.
 * By input time MutationObserver may already have discarded the newly created paragraphs.
 * Missing/ambiguous targets deliberately keep Lexical's normal behavior.
 */
export function registerMultilineComposition(editor: LexicalEditor): () => void {
  let pending: Replacement | null = null;
  let consumedText: string | null = null;
  let ownsComposition = false;
  let boundRoot: HTMLElement | null = null;
  const detach = (): void => {
    boundRoot?.removeEventListener("beforeinput", beforeInput, true);
    boundRoot?.removeEventListener("compositionstart", reset, true);
    boundRoot?.removeEventListener("compositionend", onCompositionEnd);
    boundRoot?.removeEventListener("blur", reset, true);
    boundRoot = null;
  };
  const reset = (): void => {
    pending = null;
    consumedText = null;
    ownsComposition = false;
  };
  const releaseComposition = (phase: "idle" | "ending-safari"): void => {
    $setCompositionKey(null);
    $addUpdateTag(COMPOSITION_END_TAG);
    editor._inputState.compositionPhase = phase;
  };
  const scheduleDeferredRelease = (phase: "ending-firefox" | "ending-safari"): void => {
    const nextPhase = phase === "ending-firefox" ? "idle" : "ending-safari";
    queueMicrotask(() => {
      if (!ownsComposition || editor._inputState.compositionPhase !== phase) return;
      const finish = (): void => {
        if (!ownsComposition || editor._inputState.compositionPhase !== phase) return;
        releaseComposition(nextPhase);
      };
      if (editor._updating) finish();
      else editor.update(finish, { discrete: true });
    });
  };
  // Desktop WebKit stores ending-safari and skips COMPOSITION_END_COMMAND.
  // The following keydown drops KEY_DOWN_COMMAND while the composition key is set,
  // then consumes a confirming Backspace only if that phase is still set.
  const onCompositionEnd = (): void => {
    if (
      !ownsComposition ||
      !editor.isComposing() ||
      editor._inputState.compositionPhase !== "ending-safari"
    )
      return;
    const finish = (): void => {
      if (!ownsComposition || editor._inputState.compositionPhase !== "ending-safari") return;
      releaseComposition("ending-safari");
    };
    if (editor._updating) finish();
    else editor.update(finish, { discrete: true });
  };
  const beforeInput = (event: InputEvent): void => {
    pending = null;
    consumedText = null;
    // Only an update applied below may keep ownership. A declined multiline
    // update in this same composition must leave compositionend to Lexical.
    ownsComposition = false;
    if (
      event.inputType !== "insertCompositionText" ||
      event.data === null ||
      !/[\r\n]/u.test(event.data)
    )
      return;
    const root = editor.getRootElement();
    const range = event.getTargetRanges?.()[0];
    if (
      !root ||
      !range ||
      !root.contains(range.startContainer) ||
      !root.contains(range.endContainer)
    )
      return;
    editor.getEditorState().read(
      () => {
        const selection = $createRangeSelection();
        selection.applyDOMRange(range);
        const { anchor, focus } = selection;
        if (anchor.key !== focus.key || anchor.type !== "text" || focus.type !== "text") return;
        const node = anchor.getNode();
        // Chips and decorated/entity nodes have separate ownership and are not safe to restore.
        if (!$isTextNode(node) || node.getType() !== "text" || !node.isSimpleText()) return;
        const layout = $composerLayout();
        const start = $detectOffsetOfPoint(layout, anchor);
        const end = $detectOffsetOfPoint(layout, focus);
        if (start === null || end === null || start > end) return;
        const parent = node.getParent();
        const parentDOM = parent && editor.getElementByKey(parent.getKey());
        if (!parentDOM || parentDOM.parentNode !== root) return;
        pending = {
          key: node.getKey(),
          original: node.getTextContent(),
          start,
          end,
          text: event.data!.replace(/\r\n?/gu, "\n"),
          outside: $outsideSignature(node.getKey()),
          rootChildren: [...root.childNodes],
          parentDOM,
          parentChildren: [...parentDOM.childNodes],
        };
      },
      { editor },
    );
  };
  return mergeRegister(
    editor.registerRootListener((root) => {
      detach();
      boundRoot = root;
      reset();
      root?.addEventListener("beforeinput", beforeInput, true);
      root?.addEventListener("compositionstart", reset, true);
      root?.addEventListener("compositionend", onCompositionEnd);
      root?.addEventListener("blur", reset, true);
    }),
    editor.registerCommand(
      INPUT_COMMAND,
      (event) => {
        if (event.inputType !== "insertCompositionText") {
          pending = null;
          consumedText = null;
          return false;
        }
        const text = event.data?.replace(/\r\n?/gu, "\n");
        if (pending === null) {
          if (!(ownsComposition && text === consumedText)) return false;
          // Firefox can emit this duplicate after compositionend, with no new
          // beforeinput. The bridge already ran while still composing.
          const phase = editor._inputState.compositionPhase;
          if (phase === "ending-firefox" || phase === "ending-safari")
            scheduleDeferredRelease(phase);
          return true;
        }
        const snapshot = pending;
        pending = null;
        if (text !== snapshot.text) return false;
        const node = $getNodeByKey(snapshot.key);
        if (
          !$isTextNode(node) ||
          !node.isAttached() ||
          node.getType() !== "text" ||
          $outsideSignature(snapshot.key) !== snapshot.outside
        )
          return false;
        const root = editor.getRootElement();
        if (root === null) return false;
        // input may beat MutationObserver. Restore the pre-event managed block
        // seats before reconciliation, removing only DOM newly introduced here.
        // Move retained nodes out first: a native paragraph may currently contain
        // the original managed span, which must not be removed with that paragraph.
        for (const child of snapshot.parentChildren) snapshot.parentDOM.append(child);
        for (const child of [...snapshot.parentDOM.childNodes]) {
          if (!snapshot.parentChildren.includes(child)) snapshot.parentDOM.removeChild(child);
        }
        for (const child of snapshot.rootChildren) root.append(child);
        for (const child of [...root.childNodes]) {
          if (!snapshot.rootChildren.includes(child)) root.removeChild(child);
        }
        // Restore only the affected node, not the root or references outside the target.
        // Clearing the key during insertion avoids composing insertText's anchor rewind.
        $setCompositionKey(null);
        node.setTextContent(snapshot.original);
        if (
          !$replaceDetectSpanWithText({ start: snapshot.start, end: snapshot.end }, snapshot.text)
        )
          return false;
        const selection = $getSelection();
        if ($isRangeSelection(selection) && $isTextNode(selection.anchor.getNode()))
          $setCompositionKey(selection.anchor.key);
        // Reconcile affected blocks even if the browser relocated the managed span.
        for (const block of $getRoot().getChildren()) block.markDirty();
        consumedText = snapshot.text;
        ownsComposition = true;
        const phase = editor._inputState.compositionPhase;
        // Keep the composition key until this update commits. Clearing it earlier
        // lets the restored DOM mutate back over the imported text, and transforms
        // would also run on the node this update just created.
        // Firefox has already fired compositionend. Desktop WebKit may already be
        // ending-safari; keep that phase so the next keydown can consume Backspace.
        if (phase === "ending-firefox" || phase === "ending-safari") scheduleDeferredRelease(phase);
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    ),
    editor.registerCommand(
      COMPOSITION_END_COMMAND,
      () => {
        if (!ownsComposition) return false;
        // The complete replacement was already imported; Lexical's trailing-LF
        // fallback would otherwise split remaining punctuation at the old DOM caret.
        $setCompositionKey(null);
        $addUpdateTag(COMPOSITION_END_TAG);
        reset();
        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    ),
    () => {
      detach();
      reset();
    },
  );
}
