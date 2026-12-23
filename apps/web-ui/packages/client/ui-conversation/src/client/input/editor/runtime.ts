/** The Composer model's private Lexical editor, projections, and node operations. */
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { LexicalEditor, NodeKey } from "lexical";
import {
  $addUpdateTag,
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  $isRootNode,
  BEFORE_INPUT_COMMAND,
  BLUR_COMMAND,
  CLEAR_HISTORY_COMMAND,
  COMMAND_PRIORITY_CRITICAL,
  COMMAND_PRIORITY_LOW,
  DRAGOVER_COMMAND,
  DROP_COMMAND,
  createEditor,
  HISTORY_MERGE_TAG,
  HISTORY_PUSH_TAG,
  PASTE_TAG,
  RootNode,
  SELECTION_CHANGE_COMMAND,
  SKIP_DOM_SELECTION_TAG,
} from "lexical";
import { registerPlainText } from "@lexical/plain-text";
import { createEmptyHistoryState, registerHistory, type HistoryState } from "@lexical/history";
import { mergeRegister } from "@lexical/utils";
import type { DraftReference, ReferenceInsert } from "../../contract/draft-editor.ts";
import {
  clearThreadReferenceDrag,
  hasThreadReferenceDrag,
  readThreadReferenceDrag,
  threadReferenceInsert,
} from "../../thread-reference.ts";
import { registerReferenceActivation } from "./reference-activation.ts";
import { registerCapsLockComposition } from "./ime-caps-lock.ts";
import { registerLineBreakCompositionCaret } from "./ime-linebreak-caret.ts";
import { registerMultilineComposition } from "./ime-multiline.ts";
import { registerSelectionCompositionGuard } from "./ime-selection-replace.ts";
import { ReferenceChipNode, $createReferenceChipNode } from "./chip-node.tsx";
import { registerSkillReferences } from "./skill-reference.ts";
import { refreshClaimDecoration, registerClaimDecoration } from "./claim-decor.ts";
import { registerTextRefDecoration, rescanTextRefs, TextRefNode } from "./text-ref.ts";
import type { EditorProjection } from "./projection.ts";
import { $composerLayout, $projectComposer, detectOffsetOfClipboardOffset } from "./projection.ts";
import { $replaceDetectSpanWithNodes, $replaceDetectSpanWithText } from "./span-map.ts";
import type { DetectSpan } from "./span-map.ts";

type Lexicon = ReadonlyMap<"/" | "@" | "#", readonly string[]>;

/** Model callbacks read at the same editor registration and update points. */
interface DraftEditorRuntimeDeps {
  readonly onUpdate: () => void;
  readonly onCompositionEnd?: () => void;
  readonly openReference: (
    source: string | undefined,
    reference: Pick<ReferenceInsert, "ref" | "appearance">,
  ) => boolean;
  readonly activeClaimToken: () => string | null;
  readonly lexicon: () => Lexicon;
  readonly resolveLexicon: () => ObservableSnapshot<Lexicon> | undefined;
}

/**
 * Detect-projection and legacy reference placeholders stripped from every
 * external text entering the document (paste, persisted-draft seed): a chip
 * is the only legitimate source of U+FFFC in the detect projection, so a
 * literal one in text would forge chip positions.
 */
const REFERENCE_PLACEHOLDER_RE = /[\uE100-\uE11D\uFFFC]/gu;

/** Undo merge window for contiguous typing, in ms (the old machine's mergeWindowMs). */
const HISTORY_MERGE_DELAY_MS = 1000;

/** One model-owned editor; registration and disposal remain with its model. */
export class DraftEditorRuntime {
  /** The editor bound by the Composer's contenteditable host. */
  readonly editor: LexicalEditor;
  private readonly history: HistoryState = createEmptyHistoryState();
  private projected: EditorProjection = {
    detectText: "",
    clipboardText: "",
    occurrences: [],
    selection: null,
    caret: null,
  };
  /** Stable occurrence ids per chip NodeKey (undo restores keys, so ids survive it too). */
  private readonly occurrenceIds = new Map<NodeKey, number>();
  private occurrenceSeq = 0;
  /** Live lexicon subscription disposer; undefined until the controller resolves. */
  private lexiconOff: (() => void) | undefined;
  private lexiconSource: ObservableSnapshot<Lexicon> | undefined;
  private domComposing = false;

  /** @param deps - model callbacks used by editor listeners and transforms. */
  constructor(private readonly deps: DraftEditorRuntimeDeps) {
    this.editor = createEditor({
      namespace: "dsh-composer",
      nodes: [ReferenceChipNode, TextRefNode],
      onError: (error) => {
        throw error;
      },
    });
    // Seed an empty paragraph so Lexical focus() can establish a selection and
    // WebKit always has a line-box anchor for caret painting on empty drafts.
    this.editor.update(
      () => {
        const root = $getRoot();
        if (root.getChildrenSize() === 0) root.append($createParagraphNode());
      },
      { discrete: true, tag: SKIP_DOM_SELECTION_TAG },
    );
  }

  /**
   * Install editor behavior after the model holds this runtime.
   * @returns unregister callback that also detaches the editor root.
   */
  register(): () => void {
    // A retained draft selection must not move keyboard focus back from another control.
    const preserveExternalSelection = (): false => {
      const root = this.editor.getRootElement();
      if (root !== null && !root.contains(root.ownerDocument.activeElement)) {
        $addUpdateTag(SKIP_DOM_SELECTION_TAG);
      }
      return false;
    };
    const onCompositionStart = (): void => {
      this.domComposing = true;
    };
    const onCompositionEnd = (): void => {
      this.domComposing = false;
      this.deps.onCompositionEnd?.();
    };
    const unregister = mergeRegister(
      registerPlainText(this.editor),
      registerMultilineComposition(this.editor),
      registerLineBreakCompositionCaret(this.editor),
      registerCapsLockComposition(this.editor),
      registerSelectionCompositionGuard(this.editor),
      // Lexical only applies `event.getTargetRanges()` when its selection is collapsed, so an
      // IME/autocorrect `insertReplacementText` arriving while selection is non-collapsed would
      // replace the entire selection instead of the reported target range. Align the selection
      // with the first in-root target range before Lexical's EDITOR-priority handler runs.
      this.editor.registerCommand(
        BEFORE_INPUT_COMMAND,
        (event) => {
          if (event.inputType !== "insertReplacementText") return false;
          const targetRange =
            typeof event.getTargetRanges === "function"
              ? (event.getTargetRanges()[0] ?? null)
              : null;
          if (targetRange === null) return false;
          const root = this.editor.getRootElement();
          if (
            root === null ||
            !root.contains(targetRange.startContainer) ||
            !root.contains(targetRange.endContainer)
          ) {
            return false;
          }
          const selection = $getSelection();
          if (
            !$isRangeSelection(selection) ||
            selection.isCollapsed() ||
            $isRootNode(selection.anchor.getNode())
          ) {
            return false;
          }
          selection.applyDOMRange(targetRange);
          return false;
        },
        COMMAND_PRIORITY_LOW,
      ),
      this.editor.registerRootListener((root, prevRoot) => {
        prevRoot?.removeEventListener("compositionstart", onCompositionStart);
        prevRoot?.removeEventListener("compositionend", onCompositionEnd);
        this.domComposing = false;
        root?.addEventListener("compositionstart", onCompositionStart);
        root?.addEventListener("compositionend", onCompositionEnd);
      }),
      this.editor.registerCommand(
        DRAGOVER_COMMAND,
        (event) => {
          const doc = this.editor.getRootElement()?.ownerDocument;
          if (!this.editor.isEditable() || !hasThreadReferenceDrag(event, doc)) return false;
          event.preventDefault();
          event.stopPropagation();
          if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
          return true;
        },
        COMMAND_PRIORITY_CRITICAL,
      ),
      this.editor.registerCommand(
        DROP_COMMAND,
        (event) => {
          const doc = this.editor.getRootElement()?.ownerDocument;
          if (!this.editor.isEditable()) return false;
          const reference = readThreadReferenceDrag(event, doc);
          if (reference === undefined) return false;
          event.preventDefault();
          event.stopPropagation();
          if (event.dataTransfer !== null) event.dataTransfer.dropEffect = "copy";
          clearThreadReferenceDrag();
          return this.insertFileReferences([threadReferenceInsert(reference)]);
        },
        COMMAND_PRIORITY_CRITICAL,
      ),
      this.editor.registerCommand(
        BLUR_COMMAND,
        () => {
          // Finish this batch before an explicit focus can restore its updated selection.
          this.editor.update(preserveExternalSelection, { discrete: true });
          return false;
        },
        COMMAND_PRIORITY_CRITICAL,
      ),
      this.editor.registerCommand(
        SELECTION_CHANGE_COMMAND,
        preserveExternalSelection,
        COMMAND_PRIORITY_CRITICAL,
      ),
      this.editor.registerNodeTransform(RootNode, preserveExternalSelection),
      registerReferenceActivation(this.editor, (source, reference) =>
        this.deps.openReference(source, reference),
      ),
      registerHistory(this.editor, this.history, HISTORY_MERGE_DELAY_MS),
      this.editor.registerUpdateListener(() => {
        this.deps.onUpdate();
      }),
      registerSkillReferences(this.editor),
      registerClaimDecoration(this.editor, () => this.deps.activeClaimToken()),
      registerTextRefDecoration(
        this.editor,
        () => this.deps.lexicon(),
        () => this.deps.activeClaimToken(),
      ),
      () => {
        this.lexiconOff?.();
        this.lexiconOff = undefined;
        this.lexiconSource = undefined;
      },
    );
    return () => {
      unregister();
      this.editor.setRootElement(null);
    };
  }

  /** The latest committed editor projection. */
  get projection(): EditorProjection {
    return this.projected;
  }

  /** Whether an IME composition session is currently active in the editor. */
  isComposing(): boolean {
    return this.domComposing || this.editor.isComposing();
  }

  /**
   * Run one editor edit whose result is observable on return. At the top
   * level this is a discrete update. Inside this editor's own update —
   * command handlers land here synchronously (space/enter picks, paste) —
   * $-functions are already legal, and wrapping them in update() would DEFER
   * them past the synchronous bail answer (and a nested discrete throws);
   * the body runs directly and the outer update commits it.
   * @param fn - the $-edit body.
   */
  private applyEdit(fn: () => void, tag?: string): void {
    if (this.editor._updating) {
      // Nested application joins the enclosing update (the PASTE_COMMAND
      // dispatch path always lands here), so the tag attaches to that update.
      if (tag !== undefined) $addUpdateTag(tag);
      fn();
      return;
    }
    this.editor.update(fn, { discrete: true, ...(tag === undefined ? {} : { tag }) });
  }

  /**
   * Run a top-level edit now, or in a microtask when called from inside an
   * update of this editor (a key command handler). Nested edits and update
   * callbacks both run while the editor still counts as updating, so the
   * edit's revision would not be observable when it returns.
   * @param fn - the edit, run outside any update.
   */
  afterUpdate(fn: () => void): void {
    // Not an update onUpdate callback: it runs while the editor still commits, where a new update is unsafe.
    if (this.editor._updating) queueMicrotask(fn);
    else fn();
  }

  /**
   * Reconnect decorations when the optional trigger provider changes.
   * The rescan reads the current editor and does not replace its content.
   */
  refreshLexiconSubscription(): void {
    const lexicon = this.deps.resolveLexicon();
    if (lexicon === this.lexiconSource) return;
    this.lexiconOff?.();
    this.lexiconSource = lexicon;
    this.lexiconOff = lexicon?.subscribe(() => {
      rescanTextRefs(this.editor);
    });
    rescanTextRefs(this.editor);
  }

  /**
   * Re-project inside the existing editor update callback.
   * @returns the projection preceding this read.
   */
  refreshProjection(): EditorProjection {
    const prev = this.projected;
    this.projected = this.editor
      .getEditorState()
      .read(() => $projectComposer((key) => this.occurrenceIdOf(key)));
    return prev;
  }

  private occurrenceIdOf(key: NodeKey): number {
    const existing = this.occurrenceIds.get(key);
    if (existing !== undefined) return existing;
    this.occurrenceSeq += 1;
    this.occurrenceIds.set(key, this.occurrenceSeq);
    return this.occurrenceSeq;
  }

  /**
   * Replace the whole draft (persisted-draft seed and programmatic writes).
   * Placeholder-sanitized; newlines split paragraphs; the caret lands at the
   * end. Merged into history so a seed is not an undoable step of its own,
   * unless `undoable` makes the replacement its own undo step.
   * @param text - the full next draft.
   * @param undoable - record the replacement as a separate undo step.
   */
  setDraft(text: string, undoable = false): void {
    const clean = text.replace(REFERENCE_PLACEHOLDER_RE, "");
    if (clean === this.projection.clipboardText && this.projection.occurrences.length === 0) return;
    if (undoable) this.keepUndoBaseline();
    this.editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        for (const line of clean.split("\n")) {
          const paragraph = $createParagraphNode();
          if (line !== "") paragraph.append($createTextNode(line));
          root.append(paragraph);
        }
        root.selectEnd();
      },
      { discrete: true, tag: undoable ? HISTORY_PUSH_TAG : HISTORY_MERGE_TAG },
    );
  }

  /**
   * Insert pasted plain text over the current editor selection
   * (placeholder-sanitized). The paste event's own default is suppressed by
   * the caller; PASTE_TAG makes the paste its own history boundary, so one
   * undo never removes both the paste and typing inside the merge window.
   * @param text - pasted plain text.
   */
  paste(text: string): void {
    const clean = text.replace(REFERENCE_PLACEHOLDER_RE, "").replace(/\r\n?/gu, "\n");
    if (clean === "") return;
    this.applyEdit(() => {
      const selection = $getSelection();
      if ($isRangeSelection(selection)) {
        selection.insertRawText(clean);
        return;
      }
      // No selection yet (never-focused surface): land at the document end,
      // growing the first paragraph when the tree is empty.
      const root = $getRoot();
      if (root.getChildrenSize() === 0) root.append($createParagraphNode());
      root.selectEnd().insertRawText(clean);
    }, PASTE_TAG);
  }

  /**
   * The live selection as a detect-coordinate span (menu-launcher synthetic
   * hits replace it on pick); an absent selection answers a collapsed span at
   * the document end.
   * @returns the ordered [start, end) span in detect coordinates.
   */
  caretSpan(): { start: number; end: number } {
    if (this.projection.selection !== null) return this.projection.selection;
    const at = this.projection.detectText.length;
    return { start: at, end: at };
  }

  /**
   * Replace a mapped span without applying the model's phase or revision guards.
   * @param span - detect-coordinate range.
   * @param text - inserted text.
   * @returns whether the range mapped and the edit applied.
   */
  replaceText(span: DetectSpan, text: string): boolean {
    let applied = false;
    this.applyEdit(() => {
      applied = $replaceDetectSpanWithText(span, text);
    });
    return applied;
  }

  /**
   * Insert an asynchronous text result as one independent undo operation.
   * @param span - owner-validated insertion range.
   * @param text - text sanitized with the same rules as paste.
   * @returns whether the range mapped and the edit applied.
   */
  insertAsyncText(span: DetectSpan, text: string): boolean {
    let applied = false;
    const clean = text.replace(REFERENCE_PLACEHOLDER_RE, "");
    this.applyEdit(() => {
      applied = $replaceDetectSpanWithText(span, clean);
    }, PASTE_TAG);
    return applied;
  }

  /**
   * Insert a reference chip with the existing trailing-space rule.
   * @param span - detect-coordinate range.
   * @param ref - reference fields.
   * @param tail - the character following the range before editing.
   * @returns whether the range mapped and the edit applied.
   */
  insertReference(span: DetectSpan, ref: ReferenceInsert, tail: string): boolean {
    let applied = false;
    this.applyEdit(() => {
      const nodes =
        tail === " "
          ? [$createReferenceChipNode(ref)]
          : [$createReferenceChipNode(ref), $createTextNode(" ")];
      applied = $replaceDetectSpanWithNodes(span, nodes);
    });
    return applied;
  }

  /**
   * Insert an ordered file-reference batch after the live selection without deleting it.
   * @param references - validated references in source order.
   * @param span - optional owner-validated captured selection.
   * @returns whether the insertion position accepted the batch.
   */
  insertFileReferences(references: readonly ReferenceInsert[], span?: DetectSpan): boolean {
    if (references.length === 0) return true;
    let applied = false;
    this.applyEdit(() => {
      const projection = $projectComposer((key) => this.occurrenceIdOf(key));
      const at = span?.end ?? projection.selection?.end ?? projection.detectText.length;
      const before = projection.detectText.slice(0, at);
      const nodes = references.flatMap((ref) => [
        $createReferenceChipNode(ref),
        $createTextNode(" "),
      ]);
      if (before !== "" && !/\s$/u.test(before)) nodes.unshift($createTextNode(" "));
      applied = $replaceDetectSpanWithNodes({ start: at, end: at }, nodes);
    }, PASTE_TAG);
    return applied;
  }

  /** Refresh claim-token decoration after the model's claim changes. */
  refreshClaimDecoration(): void {
    refreshClaimDecoration(this.editor);
  }

  /**
   * Clear committed content using the model's suffix decision inside the editor update.
   * @param prefixLength - returns the clipboard-prefix length to remove, or null to clear the root.
   */
  clearCommittedDraft(prefixLength: (clipboardText: string) => number | null): void {
    this.editor.update(
      () => {
        const layout = $composerLayout();
        const length = prefixLength(layout.clipboardText);
        if (length !== null) {
          $replaceDetectSpanWithText(
            { start: 0, end: detectOffsetOfClipboardOffset(layout, length) },
            "",
          );
          return;
        }
        const root = $getRoot();
        root.clear();
        root.append($createParagraphNode());
        root.selectEnd();
      },
      { discrete: true, tag: HISTORY_MERGE_TAG },
    );
  }

  /**
   * Import semantic content or a model-selected failure snapshot with fresh reference nodes.
   * @param draft - clipboard text.
   * @param occurrences - reference occurrences in clipboard order.
   */
  restoreDraft(draft: string, occurrences: readonly DraftReference[]): void {
    this.editor.update(
      () => {
        const root = $getRoot();
        root.clear();
        let paragraph = $createParagraphNode();
        root.append(paragraph);
        const appendText = (text: string): void => {
          const lines = text.replace(REFERENCE_PLACEHOLDER_RE, "").split("\n");
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i];
            if (line !== "") paragraph.append($createTextNode(line));
            if (i < lines.length - 1) {
              paragraph = $createParagraphNode();
              root.append(paragraph);
            }
          }
        };
        let cursor = 0;
        for (const occurrence of occurrences) {
          appendText(draft.slice(cursor, occurrence.offset));
          paragraph.append(
            new ReferenceChipNode(
              {
                source: occurrence.source,
                ref: occurrence.ref,
                label: occurrence.label,
                ...(occurrence.appearance === undefined
                  ? {}
                  : { appearance: occurrence.appearance }),
                clipboardText: occurrence.clipboardText,
              },
              occurrence.invalid === true,
            ),
          );
          cursor = occurrence.offset + occurrence.length;
        }
        appendText(draft.slice(cursor));
        root.selectEnd();
      },
      { discrete: true, tag: HISTORY_MERGE_TAG },
    );
  }

  /**
   * Make the current document the undo target of the next pushed step. A cut
   * history (after a submission) has no current entry to undo to, and Lexical
   * refuses to restore a root without a paragraph, so an empty root gains one first.
   */
  private keepUndoBaseline(): void {
    if (this.history.current !== null) return;
    if (this.editor.getEditorState().read(() => $getRoot().isEmpty())) {
      this.editor.update(
        () => {
          $getRoot().append($createParagraphNode());
        },
        { discrete: true, tag: HISTORY_MERGE_TAG },
      );
    }
    this.history.current = { editor: this.editor, editorState: this.editor.getEditorState() };
  }

  /** Cut the editor's undo history after a committed clear or restoration. */
  clearHistory(): void {
    this.editor.dispatchCommand(CLEAR_HISTORY_COMMAND, undefined);
  }
}
