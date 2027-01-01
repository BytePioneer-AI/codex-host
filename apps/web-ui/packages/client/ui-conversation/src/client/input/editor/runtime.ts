import type { ReactNode } from "react";
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import { baseKeymap, chainCommands } from "prosemirror-commands";
import {
  closeHistory,
  history,
  isHistoryTransaction,
  redo,
  undo,
  undoNoScroll,
} from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { Fragment, Slice, type Mark, type Node } from "prosemirror-model";
import {
  AllSelection,
  EditorState,
  NodeSelection,
  Selection,
  TextSelection,
  type Transaction,
} from "prosemirror-state";
import { DecorationSet, EditorView } from "prosemirror-view";
import type {
  DraftEditorHandle,
  DraftGestures,
  DraftReference,
  EditSelection,
  ReferenceInsert,
} from "../../contract/draft-editor.ts";
import {
  DEFAULT_PASTE_MARKDOWN_MODE,
  type PasteMarkdownMode,
} from "../../../submission-settings.ts";
import {
  clearThreadReferenceDrag,
  hasThreadReferenceDrag,
  readThreadReferenceDrag,
  threadReferenceInsert,
} from "../../thread-reference.ts";
import { activateReference } from "./reference-activation.ts";
import { registerCapsLockComposition } from "./ime-caps-lock.ts";
import { ChipPortals } from "./chip-node.tsx";
import { convertSkills } from "./skill-reference.ts";
import { decorations, decorationsPlugin, type Lexicon } from "./decorations-plugin.ts";
import { looksLikeMarkdown, parseMarkdownToDoc, serializeSliceToText } from "./markdown-codec.ts";
import {
  insertLineBreak,
  normalizeLeadingBlockToParagraph,
  splitMarkdownListItem,
  unwrapMarkdownBlockOnBackspace,
} from "./markdown-commands.ts";
import {
  projectComposer,
  detectOffsetOfClipboardOffset,
  type EditorProjection,
} from "./projection.ts";
import {
  $replaceDetectSpanWithNodes,
  $replaceDetectSpanWithText,
  cleanText,
  inlineText,
} from "./span-map.ts";
import { composerSchema as schema, hasRichMarkdown } from "./schema.ts";

interface DraftEditorRuntimeDeps {
  readonly onUpdate: (previous: EditorProjection, native: boolean) => void;
  readonly onFlush?: () => void;
  readonly onCompositionEnd?: () => void;
  readonly openReference: (
    source: string | undefined,
    reference: Pick<ReferenceInsert, "ref" | "appearance">,
  ) => boolean;
  readonly activeClaimToken: () => string | null;
  readonly lexicon: () => Lexicon;
  readonly resolveLexicon: () => ObservableSnapshot<Lexicon> | undefined;
  readonly pasteMarkdownMode?: () => PasteMarkdownMode;
}

const HISTORY_MERGE_DELAY_MS = 1000;
const PLAIN_PASTE_CHORD_WINDOW_MS = 300;

function eventBelongsToRoot(root: HTMLElement, target: EventTarget | null): boolean {
  if (!(target instanceof globalThis.Node)) return true;
  for (let node: globalThis.Node | null = target; node && node !== root; node = node.parentNode) {
    if (node instanceof HTMLElement && node.contentEditable === "false") return false;
  }
  return target === root || root.contains(target);
}

/** State belongs to the session. Only the view and its portals belong to the mounted host. */
export class DraftEditorRuntime implements DraftEditorHandle {
  private state: EditorState;
  private view?: EditorView;
  private portals?: ChipPortals;
  private detach?: () => void;
  private editable = true;
  private gestures?: DraftGestures;
  private readonly availability = new Set<() => void>();
  private occurrenceSeq = 0;
  private lexiconOff: (() => void) | undefined;
  private lexiconSource: ObservableSnapshot<Lexicon> | undefined;
  private domComposing = false;
  private composingUntil = 0;
  private flushingCompositionEnd = false;
  private markdownAttr = false;
  private plainPasteUntil = 0;
  private deferredScan = false;
  private closeNext = false;
  private projected: EditorProjection;

  constructor(private readonly deps: DraftEditorRuntimeDeps) {
    this.state = EditorState.create({
      schema,
      plugins: [
        history({ newGroupDelay: HISTORY_MERGE_DELAY_MS }),
        keymap({
          ...baseKeymap,
          Backspace: chainCommands(unwrapMarkdownBlockOnBackspace, baseKeymap.Backspace!),
          Enter: chainCommands(splitMarkdownListItem, baseKeymap.Enter!),
          "Mod-z": undo,
          "Shift-Mod-z": redo,
          "Mod-y": redo,
          "Shift-Enter": insertLineBreak,
        }),
        decorationsPlugin(deps.lexicon, deps.activeClaimToken, () => this.isComposing()),
      ],
    });
    this.projected = projectComposer(this.state);
  }

  dispose(): void {
    this.lexiconOff?.();
    this.setRootElement(null);
    this.availability.clear();
  }

  get projection(): EditorProjection {
    return this.projected;
  }
  get detectText(): string {
    return this.projected.detectText;
  }
  getRootElement(): HTMLElement | null {
    return this.view?.dom ?? null;
  }
  isComposing(): boolean {
    return this.domComposing || (this.view?.composing ?? false);
  }
  isEditable(): boolean {
    return this.editable;
  }

  setEditable(editable: boolean): void {
    if (this.editable === editable) return;
    this.editable = editable;
    this.view?.setProps({ editable: () => this.editable });
    this.availability.forEach((listener) => listener());
  }

  subscribeAvailability(listener: () => void): () => void {
    this.availability.add(listener);
    return () => this.availability.delete(listener);
  }

  bindGestures(gestures: DraftGestures): () => void {
    this.gestures = gestures;
    return () => {
      if (this.gestures === gestures) this.gestures = undefined;
    };
  }

  setRootElement(root: HTMLElement | null, renderChips?: (chips: ReactNode) => void): void {
    if (this.view) {
      this.flush();
      this.detach?.();
      this.detach = undefined;
      this.view.dom.removeAttribute("data-composer-markdown");
      this.markdownAttr = false;
      this.view.destroy();
      this.view = undefined;
      this.portals?.publish();
      this.portals = undefined;
      this.domComposing = false;
      this.composingUntil = 0;
      this.plainPasteUntil = 0;
      this.finishScan();
    }
    if (root) {
      this.portals = new ChipPortals(renderChips);
      let handledKeydown: KeyboardEvent | null = null;
      const onKeyDown = (event: KeyboardEvent) => {
        if (event.defaultPrevented || !this.view || !eventBelongsToRoot(root, event.target)) return;
        if (this.keydown(this.view, event) && !event.defaultPrevented) {
          handledKeydown = event;
        }
      };
      // Register before EditorView so Safari/WKWebView's 200ms post-compositionend
      // Enter guard in prosemirror-view cannot bypass Enter-to-send or Shift+Enter.
      root.addEventListener("keydown", onKeyDown);
      this.view = new EditorView(
        { mount: root },
        {
          state: this.state,
          editable: () => this.editable,
          dispatchTransaction: (tr) => this.apply(tr, true),
          nodeViews: { reference_chip: this.portals.create },
          clipboardTextSerializer: (slice) => serializeSliceToText(schema, slice),
          transformPastedText: cleanText,
          handleTextInput: (view, from, to, text) => {
            const clean = cleanText(text);
            if (clean === text) return false;
            const inCode = view.state.doc.resolve(from).parent.type.spec.code === true;
            const nodes = inCode ? (clean ? [schema.text(clean)] : []) : inlineText(clean);
            view.dispatch(view.state.tr.replaceWith(from, to, nodes));
            return true;
          },
          handleDOMEvents: {
            keydown: (_, event) => {
              if (handledKeydown === event) {
                handledKeydown = null;
                return true;
              }
              return false;
            },
            paste: (_, event) => this.editable && (this.gestures?.paste(event) ?? false),
            click: (view, event) => activateReference(view, event, this.deps.openReference),
            dragover: (_, event) => this.handleThreadDrag(event),
            drop: (_, event) => this.handleThreadDrag(event),
          },
        },
      );
      this.markdownAttr = false;
      this.syncSurfaceAttrs();
      this.portals.publish();
      const releaseCapsLock = registerCapsLockComposition(root);
      const start = () => {
        if (this.domComposing) return;
        this.domComposing = true;
        root.setAttribute("data-composer-composing", "");
      };
      const end = () => {
        if (this.domComposing) {
          this.domComposing = false;
          root.removeAttribute("data-composer-composing");
        }
        this.composingUntil = Date.now() + 10;
        this.flushingCompositionEnd = true;
        try {
          this.flushDOM();
        } finally {
          this.flushingCompositionEnd = false;
        }
        this.finishScan();
        this.deps.onCompositionEnd?.();
      };
      root.addEventListener("compositionstart", start);
      root.addEventListener("compositionend", end);
      this.detach = () => {
        releaseCapsLock();
        root.removeEventListener("keydown", onKeyDown);
        root.removeEventListener("compositionstart", start);
        root.removeEventListener("compositionend", end);
        root.removeAttribute("data-composer-composing");
      };
    }
    this.availability.forEach((listener) => listener());
  }

  private syncSurfaceAttrs(): void {
    const dom = this.view?.dom;
    if (!dom) return;
    if (this.projected.rich === this.markdownAttr) return;
    this.markdownAttr = this.projected.rich;
    if (this.markdownAttr) dom.setAttribute("data-composer-markdown", "");
    else dom.removeAttribute("data-composer-markdown");
  }

  /** The view has no public synchronous read barrier. Drain the same observer
   * ProseMirror flushes before keyboard commands, including same-task DOM edits. */
  private flushDOM(): void {
    const view = this.view as
      (EditorView & { domObserver?: { forceFlush?: (always: boolean) => void } }) | undefined;
    view?.domObserver?.forceFlush?.(true);
  }

  flush(): void {
    this.flushDOM();
    this.deps.onFlush?.();
  }

  private keydown(view: EditorView, event: KeyboardEvent): boolean {
    if (
      event.shiftKey &&
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      event.key.toLowerCase() === "v"
    ) {
      this.plainPasteUntil = Date.now() + PLAIN_PASTE_CHORD_WINDOW_MS;
    }
    if (!this.editable || !this.gestures) return false;
    // Safari may deliver the closing key after compositionend.
    // oxlint-disable-next-line typescript/no-deprecated
    const composing =
      event.isComposing ||
      event.keyCode === 229 ||
      this.isComposing() ||
      Date.now() < this.composingUntil;
    if (
      !composing &&
      ["Enter", " ", "Tab", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Escape"].includes(
        event.key,
      )
    ) {
      this.flush();
    }
    const sel = view.dom.ownerDocument.getSelection();
    const atEnd =
      (event.key === "ArrowUp" || event.key === "ArrowDown") &&
      sel?.isCollapsed === true &&
      sel.focusNode !== null &&
      view.dom.contains(sel.focusNode) &&
      view.posAtDOM(sel.focusNode, sel.focusOffset) >= Selection.atEnd(view.state.doc).to;
    const { caret, detectText } = this.projection;
    const handled = this.gestures.keydown(
      event,
      composing,
      atEnd,
      caret === null ? null : detectText.charAt(caret),
    );
    if (handled) return true;
    if (
      !composing &&
      event.key === "ArrowDown" &&
      !event.shiftKey &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      this.exitBlockBelow(view)
    ) {
      event.preventDefault();
      return true;
    }
    if (
      !composing &&
      event.key === "Enter" &&
      event.shiftKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.getModifierState("AltGraph") &&
      insertLineBreak(view.state, (tr) => view.dispatch(tr))
    ) {
      event.preventDefault();
      return true;
    }
    return false;
  }

  /** ArrowDown at the end of a trailing non-paragraph block continues in a new paragraph below. */
  private exitBlockBelow(view: EditorView): boolean {
    const { state } = view;
    const last = state.doc.lastChild;
    if (!last || last.type.name === "paragraph") return false;
    const end = Selection.atEnd(state.doc);
    if (state.selection.from !== end.from || state.selection.to !== end.to) return false;
    const at = state.doc.content.size;
    const tr = state.tr.insert(at, schema.node("paragraph"));
    tr.setSelection(TextSelection.create(tr.doc, at + 1));
    view.dispatch(tr.scrollIntoView());
    return true;
  }

  handleThreadDrag(event: DragEvent): boolean {
    const doc = this.view?.dom.ownerDocument;
    if (!this.editable || !doc || !hasThreadReferenceDrag(event, doc)) return false;
    const drop = event.type === "drop";
    const reference = drop ? readThreadReferenceDrag(event, doc) : undefined;
    if (drop && !reference) return false;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    if (!reference) return true;
    clearThreadReferenceDrag();
    this.flush();
    return this.insertFileReferences([threadReferenceInsert(reference)]);
  }

  focus(placement?: "end"): void {
    if (placement === "end") {
      this.apply(this.state.tr.setSelection(Selection.atEnd(this.state.doc)));
    }
    this.view?.focus();
  }

  private readonly chip = (ref: ReferenceInsert, marks?: readonly Mark[]): Node =>
    schema.node(
      "reference_chip",
      {
        ...ref,
        occurrenceId: ++this.occurrenceSeq,
      },
      undefined,
      marks,
    );

  private apply(tr: Transaction | null, native = false, independent = false): boolean {
    if (!tr) return false;
    if (tr.docChanged) {
      if (independent || this.closeNext) closeHistory(tr);
      this.closeNext = independent;
      const defer = this.isComposing() && !this.flushingCompositionEnd;
      this.deferredScan = defer;
      if (this.flushingCompositionEnd && !tr.getMeta(decorations)) {
        tr.setMeta(decorations, "force");
      }
      if (
        !defer &&
        !isHistoryTransaction(tr) &&
        (!tr.getMeta(decorations) || this.flushingCompositionEnd)
      ) {
        convertSkills(tr, this.chip);
      }
    }
    const prev = this.projected;
    this.state = this.state.apply(tr);
    const changed = tr.docChanged || tr.selectionSet;
    if (changed) this.projected = projectComposer(this.state);
    this.view?.updateState(this.state);
    if (tr.docChanged) this.syncSurfaceAttrs();
    this.portals?.publish();
    if (changed) this.deps.onUpdate(prev, native);
    return true;
  }

  refreshLexiconSubscription(): void {
    const lexicon = this.deps.resolveLexicon();
    if (lexicon === this.lexiconSource) return;
    this.lexiconOff?.();
    this.lexiconSource = lexicon;
    this.lexiconOff = lexicon?.subscribe(() => this.rescanTextRefs());
    this.rescanTextRefs();
  }

  rescanTextRefs(): void {
    const decoState = decorations.getState(this.state);
    if (!/[/@]/u.test(this.detectText) && (!decoState || decoState === DecorationSet.empty)) return;
    if (this.isComposing()) this.deferredScan = true;
    else this.apply(this.state.tr.setMeta(decorations, true));
  }

  private finishScan(): void {
    if (!this.deferredScan) return;
    this.deferredScan = false;
    const hasSkillSyntax = this.detectText.includes("[$");
    const decoState = decorations.getState(this.state);
    const hasDecorations = decoState !== undefined && decoState !== DecorationSet.empty;
    if (!hasSkillSyntax && !/[/@]/u.test(this.detectText) && !hasDecorations) return;
    const tr = this.state.tr.setMeta(decorations, "force");
    if (hasSkillSyntax) convertSkills(tr, this.chip);
    this.apply(tr.setMeta("addToHistory", false), true);
  }

  isEmpty(): boolean {
    return (
      this.projection.clipboardText === "" &&
      this.projection.occurrences.length === 0 &&
      !this.projection.rich
    );
  }

  /**
   * Copy another editor's live ProseMirror document and selection losslessly
   * (preserving rich Markdown blocks, reference chips, and caret position).
   * Returns false when the source document is empty.
   */
  adoptFrom(source: DraftEditorRuntime): boolean {
    source.flush();
    if (source.isEmpty()) return false;
    this.occurrenceSeq = Math.max(this.occurrenceSeq, source.occurrenceSeq);
    const tr = this.state.tr.replaceWith(0, this.state.doc.content.size, source.state.doc.content);
    let selection: Selection;
    try {
      selection = Selection.fromJSON(tr.doc, source.state.selection.toJSON());
    } catch {
      selection = Selection.atEnd(tr.doc);
    }
    tr.setSelection(selection);
    this.apply(tr.setMeta("addToHistory", false), false, false);
    this.clearHistory();
    return true;
  }

  setDraft(text: string, undoable = false): void {
    const clean = cleanText(text);
    if (
      clean === this.projection.clipboardText &&
      !this.projection.occurrences.length &&
      !this.projection.rich
    ) {
      return;
    }
    const blocks = clean
      .split("\n")
      .map((line) => schema.node("paragraph", null, line ? schema.text(line) : undefined));
    this.replaceDocument(blocks, undoable);
  }

  private replaceDocument(blocks: Node[], undoable: boolean): void {
    const tr = this.state.tr.replaceWith(0, this.state.doc.content.size, blocks);
    tr.setSelection(Selection.atEnd(tr.doc));
    this.apply(tr.setMeta("addToHistory", undoable), false, undoable);
  }

  restoreDraft(draft: string, occurrences: readonly DraftReference[]): void {
    const nodes: Node[] = [];
    let cursor = 0;
    for (const occurrence of occurrences) {
      nodes.push(...inlineText(draft.slice(cursor, occurrence.offset)), this.chip(occurrence));
      cursor = occurrence.offset + occurrence.length;
    }
    nodes.push(...inlineText(draft.slice(cursor)));
    this.replaceDocument([schema.node("paragraph", null, nodes)], false);
  }

  caretSpan(): EditSelection {
    const end = this.detectText.length;
    return this.projection.selection ?? { start: end, end };
  }

  paste(text: string, options?: { readonly plain?: boolean }): void {
    this.flush();
    const clean = cleanText(text);
    if (!clean) return;
    const forcePlain = options?.plain === true || Date.now() < this.plainPasteUntil;
    this.plainPasteUntil = 0;
    const mode = this.deps.pasteMarkdownMode?.() ?? DEFAULT_PASTE_MARKDOWN_MODE;
    const inCodeBlock = this.state.selection.$from.parent.type.spec.code === true;
    if (!forcePlain && !inCodeBlock && mode === "rendered" && looksLikeMarkdown(clean)) {
      const parsed = parseMarkdownToDoc(schema, clean);
      const isSingleLineBlock =
        !clean.includes("\n") &&
        parsed.firstChild?.type.name !== "paragraph" &&
        this.state.selection.$from.parent.content.size > 0;
      if (!isSingleLineBlock && hasRichMarkdown(parsed)) {
        const trailingParagraph = parsed.lastChild?.type.name !== "paragraph";
        const content = trailingParagraph
          ? parsed.content.append(Fragment.from(schema.node("paragraph")))
          : parsed.content;
        const openStart = parsed.firstChild?.type.name === "paragraph" ? 1 : 0;
        // Leave the caret in a normal paragraph: an open end lands in the
        // appended paragraph, or in the existing trailing paragraph.
        const slice = new Slice(content, openStart, 1);
        this.apply(this.state.tr.replaceSelection(slice).scrollIntoView(), false, true);
        return;
      }
    }
    this.insertAsyncText(this.caretSpan(), clean);
  }

  replaceText(span: EditSelection, text: string): boolean {
    return this.apply($replaceDetectSpanWithText(this.state.tr, span, text));
  }

  replaceCommandClaim(span: EditSelection, token: string): boolean {
    const tr = $replaceDetectSpanWithText(this.state.tr, span, token);
    if (!tr) return false;
    normalizeLeadingBlockToParagraph(tr);
    const caret = Math.min(1 + Fragment.fromArray(inlineText(token)).size, tr.doc.content.size);
    tr.setSelection(TextSelection.create(tr.doc, caret));
    return this.apply(tr.scrollIntoView());
  }

  insertAsyncText(span: EditSelection, text: string): boolean {
    const sel = this.state.selection;
    const caret = this.projection.selection;
    if (
      sel instanceof AllSelection &&
      caret !== null &&
      span.start === caret.start &&
      span.end === caret.end
    ) {
      const block = schema.node("paragraph", null, inlineText(cleanText(text)));
      const tr = this.state.tr.replaceWith(0, this.state.doc.content.size, [block]);
      const pos = Math.min(1 + block.content.size, tr.doc.content.size);
      tr.setSelection(TextSelection.create(tr.doc, pos));
      return this.apply(tr, false, true);
    }
    if (
      sel instanceof NodeSelection &&
      sel.node.isBlock &&
      sel.node.isLeaf &&
      caret !== null &&
      span.start === caret.start &&
      span.end === caret.end
    ) {
      const block = schema.node("paragraph", null, inlineText(cleanText(text)));
      const tr = this.state.tr.replaceSelectionWith(block);
      const pos = Math.min(sel.from + 1 + block.content.size, tr.doc.content.size);
      tr.setSelection(TextSelection.create(tr.doc, pos));
      return this.apply(tr, false, true);
    }
    return this.apply($replaceDetectSpanWithText(this.state.tr, span, text), false, true);
  }

  insertReference(span: EditSelection, ref: ReferenceInsert, tail: string): boolean {
    const nodes = [this.chip(ref)];
    if (tail !== " ") nodes.push(schema.text(" "));
    return this.apply($replaceDetectSpanWithNodes(this.state.tr, span, nodes));
  }

  insertFileReferences(references: readonly ReferenceInsert[], span?: EditSelection): boolean {
    if (!references.length) return true;
    const at = (span ?? this.caretSpan()).end;
    const nodes = references.flatMap((ref) => [this.chip(ref), schema.text(" ")]);
    if (at > 0 && !/\s/u.test(this.detectText.charAt(at - 1))) nodes.unshift(schema.text(" "));
    return this.apply(
      $replaceDetectSpanWithNodes(this.state.tr, { start: at, end: at }, nodes),
      false,
      true,
    );
  }

  clearCommittedDraft(prefixLength: (clipboardText: string) => number | null): void {
    const length = prefixLength(this.projection.clipboardText);
    if (length === null) {
      this.replaceDocument([schema.node("paragraph")], false);
      return;
    }
    if (this.projection.rich) {
      this.setDraft(this.projection.clipboardText.slice(length), false);
      return;
    }
    const end = detectOffsetOfClipboardOffset(this.projection, length);
    const tr = $replaceDetectSpanWithText(this.state.tr, { start: 0, end }, "");
    if (tr) this.apply(tr.setMeta("addToHistory", false));
  }

  undo(): boolean {
    this.flush();
    return undoNoScroll(this.state, (tr) => this.apply(tr));
  }

  clearHistory(): void {
    const { doc, selection, plugins } = this.state;
    this.state = EditorState.create({ doc, selection, plugins });
    this.closeNext = false;
    this.view?.updateState(this.state);
  }
}
