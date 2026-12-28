/** ProseMirror WYSIWYG rich-text editor with GFM Markdown sync, CJK IME guard, and command handle. */
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { baseKeymap, lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import { history, redo, redoDepth, undo, undoDepth } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import type { MarkType, Node as PMNode, NodeType } from "prosemirror-model";
import {
  AllSelection,
  EditorState,
  NodeSelection,
  Selection,
  TextSelection,
  type Command,
  type Transaction,
} from "prosemirror-state";
import { EditorView } from "prosemirror-view";
import { observeComposition } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  EMPTY_FORMAT_STATE,
  type EditorFormatCommand,
  type EditorFormatState,
} from "./ArtifactEditorFormatPill.tsx";
import {
  parseMarkdownToRichDoc,
  richMarkdownSchema,
  serializeRichDocToMarkdown,
} from "./markdown-rich-codec.ts";
import css from "./ArtifactRichEditor.module.css";

export interface ArtifactRichEditorHandle {
  executeCommand: (command: EditorFormatCommand) => void;
  focus: () => void;
}

export interface ArtifactRichEditorProps {
  readonly value: string;
  readonly placeholder: string;
  readonly ariaLabel: string;
  readonly onChange: (markdown: string) => void;
  readonly onFormatStateChange: (state: EditorFormatState) => void;
  readonly onSaveShortcut: () => void;
}

const EXTERNAL_SYNC_META = "artifact-rich-external-sync";
const HISTORY_META_KEY = "history$";

function isHistoryTransaction(tr: Transaction): boolean {
  return tr.getMeta(HISTORY_META_KEY) !== undefined;
}

interface ChangedRange {
  readonly from: number;
  readonly to: number;
}

function computeHistoryChangedRange(tr: Transaction, docSize: number): ChangedRange | null {
  let minFrom = Number.POSITIVE_INFINITY;
  let maxTo = -1;

  for (let i = 0; i < tr.steps.length; i += 1) {
    let stepFrom = Number.POSITIVE_INFINITY;
    let stepTo = -1;
    const stepMap = tr.mapping.maps[i];
    if (stepMap !== undefined) {
      stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        if (newStart < stepFrom) stepFrom = newStart;
        if (newEnd > stepTo) stepTo = newEnd;
      });
    }

    if (stepTo < 0) {
      const step = tr.steps[i] as { from?: unknown; to?: unknown } | undefined;
      if (step !== undefined && typeof step.from === "number" && typeof step.to === "number") {
        stepFrom = step.from;
        stepTo = step.to;
      }
    }

    if (stepTo >= 0) {
      const tailMapping = tr.mapping.slice(i + 1);
      const mappedFrom = Math.max(0, Math.min(docSize, tailMapping.map(stepFrom, -1)));
      const mappedTo = Math.max(mappedFrom, Math.min(docSize, tailMapping.map(stepTo, 1)));
      if (mappedFrom < minFrom) minFrom = mappedFrom;
      if (mappedTo > maxTo) maxTo = mappedTo;
    }
  }

  if (!Number.isFinite(minFrom) || maxTo < 0) return null;
  return { from: minFrom, to: maxTo };
}

function selectionCrossesUnrelatedTable(
  doc: PMNode,
  from: number,
  to: number,
  changed: ChangedRange | null,
): boolean {
  let crossed = false;
  doc.nodesBetween(from, to, (node, pos) => {
    if (crossed) return false;
    if (node.type === richMarkdownSchema.nodes.table) {
      const tableEnd = pos + node.nodeSize;
      const changeTouchesTable = changed !== null && changed.to >= pos && changed.from <= tableEnd;
      if (!changeTouchesTable) {
        crossed = true;
        return false;
      }
    }
    return undefined;
  });
  return crossed;
}

function resolveSafeCursorNear(doc: PMNode, pos: number): Selection {
  const clamped = Math.max(0, Math.min(doc.content.size, pos));
  const $pos = doc.resolve(clamped);
  if ($pos.parent.inlineContent) {
    return TextSelection.create(doc, clamped);
  }
  return Selection.near($pos, -1);
}

/**
 * Guard undo/redo transactions against restoring stale or inflated cross-block selections
 * (e.g., spanning across a paragraph, table, and following list) when the actual undone/redone
 * edit only touched a narrower range.
 */
function clampHistorySelection(tr: Transaction, state: EditorState): Selection | null {
  const sel = state.selection;
  const doc = state.doc;
  const changed = computeHistoryChangedRange(tr, doc.content.size);

  if (sel instanceof AllSelection) {
    if (changed !== null && changed.from > 1 && changed.to < doc.content.size - 1) {
      return resolveSafeCursorNear(doc, changed.to);
    }
    if (changed !== null) {
      const $chgFrom = doc.resolve(changed.from);
      const $chgTo = doc.resolve(changed.to);
      if ($chgFrom.sameParent($chgTo)) {
        return resolveSafeCursorNear(doc, changed.to);
      }
    }
    return null;
  }

  if (sel.empty && sel instanceof TextSelection) {
    return null;
  }

  if (sel instanceof NodeSelection) {
    if (changed !== null && (sel.from < changed.from || sel.to > changed.to)) {
      return resolveSafeCursorNear(doc, changed.to);
    }
    return null;
  }

  if (changed === null) {
    return !sel.$from.sameParent(sel.$to) ? resolveSafeCursorNear(doc, sel.head) : null;
  }

  const $chgFrom = doc.resolve(changed.from);
  const $chgTo = doc.resolve(changed.to);
  const changeInSingleBlock = $chgFrom.sameParent($chgTo) && $chgFrom.parent.isTextblock;

  const spillsOutsideChange = sel.from < changed.from || sel.to > changed.to;
  const crossesBlocksWhenEditWasSingleBlock = changeInSingleBlock && !sel.$from.sameParent(sel.$to);
  const crossesTable = selectionCrossesUnrelatedTable(doc, sel.from, sel.to, changed);

  if (spillsOutsideChange || crossesBlocksWhenEditWasSingleBlock || crossesTable) {
    return resolveSafeCursorNear(doc, changed.to);
  }

  return null;
}

/** Applies a ProseMirror transaction while clamping anomalous history undo/redo selections. */
export function applyRichEditorTransaction(state: EditorState, tr: Transaction): EditorState {
  const nextState = state.apply(tr);
  if (!isHistoryTransaction(tr)) {
    return nextState;
  }
  const safeSelection = clampHistorySelection(tr, nextState);
  if (safeSelection === null || safeSelection.eq(nextState.selection)) {
    return nextState;
  }
  return nextState.apply(nextState.tr.setSelection(safeSelection).setMeta("addToHistory", false));
}

/** Force-reconciles the browser DOM Selection with ProseMirror's state selection after history/focus updates. */
function syncDomSelectionToState(view: EditorView): void {
  if (!view.hasFocus()) return;
  const win = view.dom.ownerDocument.defaultView;
  const domSel = win?.getSelection();
  if (domSel === null || domSel === undefined) return;
  try {
    const { anchor, head, empty } = view.state.selection;
    const anchorDom = view.domAtPos(anchor);
    if (empty) {
      domSel.collapse(anchorDom.node, anchorDom.offset);
      return;
    }
    const headDom = view.domAtPos(head);
    domSel.collapse(anchorDom.node, anchorDom.offset);
    domSel.extend(headDom.node, headDom.offset);
  } catch {
    // Ignore transient DOM detachment while editor unmounts.
  }
}

interface AncestorMatch {
  readonly node: PMNode;
  readonly depth: number;
  readonly pos: number;
}

function findAncestor(
  state: EditorState,
  predicate: (node: PMNode) => boolean,
): AncestorMatch | null {
  const { $from } = state.selection;
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    const node = $from.node(depth);
    if (predicate(node)) {
      return { node, depth, pos: $from.before(depth) };
    }
  }
  return null;
}

function isMarkActive(state: EditorState, markType: MarkType): boolean {
  const { from, $from, to, empty } = state.selection;
  if (empty) {
    return Boolean(markType.isInSet(state.storedMarks ?? $from.marks()));
  }
  return state.doc.rangeHasMark(from, to, markType);
}

function isDocEmpty(doc: PMNode): boolean {
  return (
    doc.childCount === 1 &&
    doc.firstChild?.type === richMarkdownSchema.nodes.paragraph &&
    doc.firstChild.content.size === 0
  );
}

function computeFormatState(state: EditorState): EditorFormatState {
  const { $from } = state.selection;
  const parent = $from.parent;
  const rawHeadingLevel =
    parent.type === richMarkdownSchema.nodes.heading ? Number(parent.attrs.level) : null;
  const headingLevel: 1 | 2 | 3 | null =
    rawHeadingLevel === 1 || rawHeadingLevel === 2 || rawHeadingLevel === 3
      ? rawHeadingLevel
      : null;

  const nearestList = findAncestor(
    state,
    (node) =>
      node.type === richMarkdownSchema.nodes.bullet_list ||
      node.type === richMarkdownSchema.nodes.ordered_list,
  );
  const inBlockquote = findAncestor(
    state,
    (node) => node.type === richMarkdownSchema.nodes.blockquote,
  );
  const inTable = findAncestor(state, (node) => node.type === richMarkdownSchema.nodes.table);

  return {
    canUndo: undoDepth(state) > 0,
    canRedo: redoDepth(state) > 0,
    headingLevel,
    bold: isMarkActive(state, richMarkdownSchema.marks.strong!),
    italic: isMarkActive(state, richMarkdownSchema.marks.em!),
    strike: isMarkActive(state, richMarkdownSchema.marks.strike!),
    inlineCode: isMarkActive(state, richMarkdownSchema.marks.code!),
    bulletList: nearestList?.node.type === richMarkdownSchema.nodes.bullet_list,
    orderedList: nearestList?.node.type === richMarkdownSchema.nodes.ordered_list,
    blockquote: inBlockquote !== null,
    codeBlock: parent.type === richMarkdownSchema.nodes.code_block,
    inTable: inTable !== null,
  };
}

function formatStatesEqual(a: EditorFormatState, b: EditorFormatState): boolean {
  return (
    a.canUndo === b.canUndo &&
    a.canRedo === b.canRedo &&
    a.headingLevel === b.headingLevel &&
    a.bold === b.bold &&
    a.italic === b.italic &&
    a.strike === b.strike &&
    a.inlineCode === b.inlineCode &&
    a.bulletList === b.bulletList &&
    a.orderedList === b.orderedList &&
    a.blockquote === b.blockquote &&
    a.codeBlock === b.codeBlock &&
    a.inTable === b.inTable
  );
}

/** Lifts the current list_item out of its enclosing bullet_list or ordered_list. */
const liftOutOfList: Command = (state, dispatch) => {
  const { $from } = state.selection;
  const itemMatch = findAncestor(state, (n) => n.type === richMarkdownSchema.nodes.list_item);
  if (itemMatch === null || itemMatch.depth < 2) return false;
  const listDepth = itemMatch.depth - 1;
  const listNode = $from.node(listDepth);
  if (
    listNode.type !== richMarkdownSchema.nodes.bullet_list &&
    listNode.type !== richMarkdownSchema.nodes.ordered_list
  ) {
    return false;
  }

  const listPos = $from.before(listDepth);
  const itemIndex = $from.index(listDepth);
  const beforeItems: PMNode[] = [];
  const afterItems: PMNode[] = [];
  const liftedBlocks: PMNode[] = [];

  for (let i = 0; i < listNode.childCount; i += 1) {
    const child = listNode.child(i);
    if (i < itemIndex) beforeItems.push(child);
    else if (i > itemIndex) afterItems.push(child);
    else {
      child.forEach((block) => liftedBlocks.push(block));
    }
  }

  if (liftedBlocks.length === 0) {
    liftedBlocks.push(richMarkdownSchema.nodes.paragraph!.create());
  }

  const replacement: PMNode[] = [];
  let beforeSize = 0;
  if (beforeItems.length > 0) {
    const beforeList = listNode.type.create(listNode.attrs, beforeItems);
    replacement.push(beforeList);
    beforeSize = beforeList.nodeSize;
  }
  replacement.push(...liftedBlocks);
  if (afterItems.length > 0) {
    const afterAttrs =
      listNode.type === richMarkdownSchema.nodes.ordered_list ? { order: 1 } : null;
    replacement.push(listNode.type.create(afterAttrs, afterItems));
  }

  if (dispatch) {
    const tr = state.tr.replaceWith(listPos, listPos + listNode.nodeSize, replacement);
    const targetPos = Math.min(tr.doc.content.size, listPos + beforeSize + 1);
    tr.setSelection(TextSelection.near(tr.doc.resolve(targetPos)));
    dispatch(tr.scrollIntoView());
  }
  return true;
};

function toggleListCommand(targetType: NodeType): Command {
  return (state, dispatch) => {
    const inTable = findAncestor(state, (n) => n.type === richMarkdownSchema.nodes.table);
    if (inTable !== null) return false;

    const listMatch = findAncestor(
      state,
      (n) =>
        n.type === richMarkdownSchema.nodes.bullet_list ||
        n.type === richMarkdownSchema.nodes.ordered_list,
    );

    if (listMatch !== null) {
      if (listMatch.node.type === targetType) {
        return liftOutOfList(state, dispatch);
      }
      if (dispatch) {
        const nextAttrs =
          targetType === richMarkdownSchema.nodes.ordered_list ? { order: 1 } : null;
        dispatch(state.tr.setNodeMarkup(listMatch.pos, targetType, nextAttrs).scrollIntoView());
      }
      return true;
    }

    return wrapIn(targetType)(state, dispatch);
  };
}

function toggleHeadingCommand(level: 1 | 2 | 3): Command {
  return (state, dispatch) => {
    const inTable = findAncestor(state, (n) => n.type === richMarkdownSchema.nodes.table);
    if (inTable !== null) return false;
    const { $from } = state.selection;
    if (
      $from.parent.type === richMarkdownSchema.nodes.heading &&
      Number($from.parent.attrs.level) === level
    ) {
      return setBlockType(richMarkdownSchema.nodes.paragraph!)(state, dispatch);
    }
    return setBlockType(richMarkdownSchema.nodes.heading!, { level })(state, dispatch);
  };
}

const toggleBlockquoteCommand: Command = (state, dispatch) => {
  const inTable = findAncestor(state, (n) => n.type === richMarkdownSchema.nodes.table);
  if (inTable !== null) return false;
  const quoteMatch = findAncestor(state, (n) => n.type === richMarkdownSchema.nodes.blockquote);
  if (quoteMatch !== null) {
    return lift(state, dispatch);
  }
  return wrapIn(richMarkdownSchema.nodes.blockquote!)(state, dispatch);
};

const toggleCodeBlockCommand: Command = (state, dispatch) => {
  const inTable = findAncestor(state, (n) => n.type === richMarkdownSchema.nodes.table);
  if (inTable !== null) return false;
  if (state.selection.$from.parent.type === richMarkdownSchema.nodes.code_block) {
    return setBlockType(richMarkdownSchema.nodes.paragraph!)(state, dispatch);
  }
  return setBlockType(richMarkdownSchema.nodes.code_block!, { params: "" })(state, dispatch);
};

const insertHorizontalRuleCommand: Command = (state, dispatch) => {
  const inTable = findAncestor(state, (n) => n.type === richMarkdownSchema.nodes.table);
  if (inTable !== null) return false;
  const hr = richMarkdownSchema.nodes.horizontal_rule!.create();
  const para = richMarkdownSchema.nodes.paragraph!.create();
  if (dispatch) {
    const { $from } = state.selection;
    let tr: Transaction;
    if (
      $from.depth >= 1 &&
      $from.parent.type === richMarkdownSchema.nodes.paragraph &&
      $from.parent.content.size === 0
    ) {
      const start = $from.before($from.depth);
      const end = $from.after($from.depth);
      tr = state.tr.replaceWith(start, end, [hr, para]);
      tr.setSelection(TextSelection.near(tr.doc.resolve(start + hr.nodeSize + 1)));
    } else {
      const insertPos = $from.after(1);
      tr = state.tr.insert(insertPos, [hr, para]);
      tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + hr.nodeSize + 1)));
    }
    dispatch(tr.scrollIntoView());
  }
  return true;
};

const insertTableCommand: Command = (state, dispatch) => {
  const inTable = findAncestor(state, (n) => n.type === richMarkdownSchema.nodes.table);
  if (inTable !== null) return false;
  const { table, table_row, table_header, table_cell, paragraph } = richMarkdownSchema.nodes;
  const newTable = table!.create(null, [
    table_row!.create(null, [
      table_header!.create(),
      table_header!.create(),
      table_header!.create(),
    ]),
    table_row!.create(null, [table_cell!.create(), table_cell!.create(), table_cell!.create()]),
    table_row!.create(null, [table_cell!.create(), table_cell!.create(), table_cell!.create()]),
  ]);

  if (dispatch) {
    const { $from } = state.selection;
    let insertPos: number;
    let tr: Transaction;
    if ($from.depth === 1 && $from.parent.type === paragraph && $from.parent.content.size === 0) {
      insertPos = $from.before(1);
      tr = state.tr.replaceWith(insertPos, $from.after(1), [newTable, paragraph!.create()]);
    } else {
      insertPos = $from.after(1);
      tr = state.tr.insert(insertPos, [newTable, paragraph!.create()]);
    }
    // Position cursor inside the first header cell: table (+1) -> row (+1) -> header (+1).
    tr.setSelection(TextSelection.near(tr.doc.resolve(insertPos + 3)));
    dispatch(tr.scrollIntoView());
  }
  return true;
};

function moveTableCell(direction: 1 | -1): Command {
  return (state, dispatch) => {
    const tableMatch = findAncestor(state, (n) => n.type === richMarkdownSchema.nodes.table);
    const cellMatch = findAncestor(
      state,
      (n) =>
        n.type === richMarkdownSchema.nodes.table_cell ||
        n.type === richMarkdownSchema.nodes.table_header,
    );
    if (tableMatch === null || cellMatch === null) return false;

    const cellPositions: number[] = [];
    const tableStart = tableMatch.pos + 1;
    let rowOffset = tableStart;
    tableMatch.node.forEach((row) => {
      let cellOffset = rowOffset + 1;
      row.forEach((cell) => {
        cellPositions.push(cellOffset + 1);
        cellOffset += cell.nodeSize;
      });
      rowOffset += row.nodeSize;
    });

    const currentPos = cellMatch.pos + 1;
    const currentIndex = cellPositions.indexOf(currentPos);
    if (currentIndex === -1) return false;

    const nextIndex = currentIndex + direction;
    if (nextIndex >= 0 && nextIndex < cellPositions.length) {
      if (dispatch) {
        const target = cellPositions[nextIndex]!;
        dispatch(
          state.tr.setSelection(TextSelection.near(state.doc.resolve(target))).scrollIntoView(),
        );
      }
      return true;
    }

    // Tab on the very last cell appends a new body row.
    if (direction === 1) {
      const lastRow = tableMatch.node.lastChild;
      const colCount = lastRow ? lastRow.childCount : 2;
      const cells: PMNode[] = [];
      for (let i = 0; i < colCount; i += 1) {
        const align = lastRow?.child(i)?.attrs.align ?? null;
        cells.push(richMarkdownSchema.nodes.table_cell!.create({ align }));
      }
      const newRow = richMarkdownSchema.nodes.table_row!.create(null, cells);
      const endOfTableContent = tableMatch.pos + tableMatch.node.nodeSize - 1;
      if (dispatch) {
        const tr = state.tr.insert(endOfTableContent, newRow);
        tr.setSelection(TextSelection.near(tr.doc.resolve(endOfTableContent + 2)));
        dispatch(tr.scrollIntoView());
      }
      return true;
    }

    return false;
  };
}

const insertHardBreak: Command = (state, dispatch) => {
  if (state.selection.$from.parent.type === richMarkdownSchema.nodes.code_block) {
    if (dispatch) {
      const { $from } = state.selection;
      const after = $from.after($from.depth);
      const tr = state.tr.insert(after, richMarkdownSchema.nodes.paragraph!.create());
      tr.setSelection(TextSelection.near(tr.doc.resolve(after + 1)));
      dispatch(tr.scrollIntoView());
    }
    return true;
  }
  if (dispatch) {
    dispatch(
      state.tr.replaceSelectionWith(richMarkdownSchema.nodes.hard_break!.create()).scrollIntoView(),
    );
  }
  return true;
};

const handleEnter: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;

  // Code block: insert newline directly
  if ($from.parent.type === richMarkdownSchema.nodes.code_block) {
    if (dispatch) {
      dispatch(state.tr.insertText("\n").scrollIntoView());
    }
    return true;
  }

  // Table cell: move to next cell (or append row)
  if (
    $from.parent.type === richMarkdownSchema.nodes.table_cell ||
    $from.parent.type === richMarkdownSchema.nodes.table_header
  ) {
    return moveTableCell(1)(state, dispatch);
  }

  // List item: exit on empty item, otherwise split list_item
  const itemMatch = findAncestor(state, (n) => n.type === richMarkdownSchema.nodes.list_item);
  if (itemMatch !== null && empty && $from.parent.type === richMarkdownSchema.nodes.paragraph) {
    const isDirectChild = $from.depth === itemMatch.depth + 1;
    if (isDirectChild) {
      if ($from.parent.content.size === 0 && itemMatch.node.childCount === 1) {
        return liftOutOfList(state, dispatch);
      }
      if (dispatch) {
        const checked = itemMatch.node.attrs.checked as boolean | null;
        const nextItemAttrs = { checked: checked !== null ? false : null };
        const tr = state.tr.split($from.pos, 2, [
          { type: richMarkdownSchema.nodes.list_item!, attrs: nextItemAttrs },
          { type: richMarkdownSchema.nodes.paragraph! },
        ]);
        dispatch(tr.scrollIntoView());
      }
      return true;
    }
  }

  return false;
};

const handleSmartBackspace: Command = (state, dispatch) => {
  const { $from, empty } = state.selection;
  if (!empty || $from.parentOffset > 0) return false;

  // At start of heading -> turn into paragraph
  if ($from.parent.type === richMarkdownSchema.nodes.heading) {
    return setBlockType(richMarkdownSchema.nodes.paragraph!)(state, dispatch);
  }

  // At start of empty code block -> turn into paragraph
  if (
    $from.parent.type === richMarkdownSchema.nodes.code_block &&
    $from.parent.content.size === 0
  ) {
    return setBlockType(richMarkdownSchema.nodes.paragraph!)(state, dispatch);
  }

  // At start of first block in list_item -> lift out of list
  const itemMatch = findAncestor(state, (n) => n.type === richMarkdownSchema.nodes.list_item);
  if (
    itemMatch !== null &&
    $from.depth === itemMatch.depth + 1 &&
    $from.index(itemMatch.depth) === 0
  ) {
    return liftOutOfList(state, dispatch);
  }

  // At start of first block in blockquote -> lift out of blockquote
  const quoteMatch = findAncestor(state, (n) => n.type === richMarkdownSchema.nodes.blockquote);
  if (
    quoteMatch !== null &&
    $from.depth === quoteMatch.depth + 1 &&
    $from.index(quoteMatch.depth) === 0
  ) {
    return lift(state, dispatch);
  }

  return false;
};

export function createRichEditorState(
  markdown: string,
  onSaveShortcutRef: { current: () => void } = { current: () => {} },
): EditorState {
  const doc = parseMarkdownToRichDoc(markdown);
  return EditorState.create({
    doc,
    plugins: [
      history(),
      keymap({
        "Mod-z": undo,
        "Mod-Shift-z": redo,
        "Mod-y": redo,
        "Mod-b": toggleMark(richMarkdownSchema.marks.strong!),
        "Mod-i": toggleMark(richMarkdownSchema.marks.em!),
        "Mod-Shift-x": toggleMark(richMarkdownSchema.marks.strike!),
        "Mod-e": toggleMark(richMarkdownSchema.marks.code!),
        "Mod-s": () => {
          onSaveShortcutRef.current();
          return true;
        },
        "Shift-Enter": insertHardBreak,
        Enter: handleEnter,
        Backspace: handleSmartBackspace,
        Tab: moveTableCell(1),
        "Shift-Tab": moveTableCell(-1),
      }),
      keymap(baseKeymap),
    ],
  });
}

export function executeRichFormatCommand(
  state: EditorState,
  dispatch: (tr: Transaction) => void,
  command: EditorFormatCommand,
): boolean {
  switch (command) {
    case "undo":
      return undo(state, dispatch);
    case "redo":
      return redo(state, dispatch);
    case "heading1":
      return toggleHeadingCommand(1)(state, dispatch);
    case "heading2":
      return toggleHeadingCommand(2)(state, dispatch);
    case "heading3":
      return toggleHeadingCommand(3)(state, dispatch);
    case "bold":
      return toggleMark(richMarkdownSchema.marks.strong!)(state, dispatch);
    case "italic":
      return toggleMark(richMarkdownSchema.marks.em!)(state, dispatch);
    case "strike":
      return toggleMark(richMarkdownSchema.marks.strike!)(state, dispatch);
    case "inlineCode":
      return toggleMark(richMarkdownSchema.marks.code!)(state, dispatch);
    case "bulletList":
      return toggleListCommand(richMarkdownSchema.nodes.bullet_list!)(state, dispatch);
    case "orderedList":
      return toggleListCommand(richMarkdownSchema.nodes.ordered_list!)(state, dispatch);
    case "blockquote":
      return toggleBlockquoteCommand(state, dispatch);
    case "codeBlock":
      return toggleCodeBlockCommand(state, dispatch);
    case "table":
      return insertTableCommand(state, dispatch);
    case "divider":
      return insertHorizontalRuleCommand(state, dispatch);
  }
}

function runFormatCommand(view: EditorView, command: EditorFormatCommand): void {
  const wasFocused = view.hasFocus();
  const { state, dispatch } = view;
  executeRichFormatCommand(state, dispatch, command);
  if (!wasFocused || !view.hasFocus()) {
    view.focus();
  }
  if (command === "undo" || command === "redo") {
    syncDomSelectionToState(view);
  }
}

export const ArtifactRichEditor = forwardRef<ArtifactRichEditorHandle, ArtifactRichEditorProps>(
  function ArtifactRichEditor(
    { value, placeholder, ariaLabel, onChange, onFormatStateChange, onSaveShortcut },
    ref,
  ) {
    const mountRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
    const lastEmittedMarkdownRef = useRef<string>(value);
    const lastFormatStateRef = useRef<EditorFormatState>(EMPTY_FORMAT_STATE);
    const onChangeRef = useRef(onChange);
    onChangeRef.current = onChange;
    const onFormatStateChangeRef = useRef(onFormatStateChange);
    onFormatStateChangeRef.current = onFormatStateChange;
    const onSaveShortcutRef = useRef(onSaveShortcut);
    onSaveShortcutRef.current = onSaveShortcut;
    const placeholderRef = useRef(placeholder);
    placeholderRef.current = placeholder;
    const [emptyDoc, setEmptyDoc] = useState<boolean>(() => value.trim().length === 0);

    const syncPlaceholderAttr = (view: EditorView, nextPlaceholder: string) => {
      const firstP = view.dom.querySelector(":scope > p:first-child");
      if (
        firstP instanceof HTMLElement &&
        firstP.getAttribute("data-placeholder") !== nextPlaceholder
      ) {
        firstP.setAttribute("data-placeholder", nextPlaceholder);
      }
    };

    const emitFormatState = (state: EditorState) => {
      const next = computeFormatState(state);
      if (!formatStatesEqual(lastFormatStateRef.current, next)) {
        lastFormatStateRef.current = next;
        onFormatStateChangeRef.current(next);
      }
    };

    useImperativeHandle(
      ref,
      () => ({
        executeCommand(command: EditorFormatCommand) {
          const view = viewRef.current;
          if (view === null) return;
          runFormatCommand(view, command);
        },
        focus() {
          viewRef.current?.focus();
        },
      }),
      [],
    );

    useEffect(() => {
      const host = mountRef.current;
      if (host === null) return;

      const guard = observeComposition(host.ownerDocument);
      compositionRef.current = guard;

      const initialState = createRichEditorState(lastEmittedMarkdownRef.current, onSaveShortcutRef);
      const view = new EditorView(host, {
        state: initialState,
        attributes: {
          role: "textbox",
          "aria-multiline": "true",
          "aria-label": ariaLabel,
          "data-artifact-rich-editor": "",
        },
        handleKeyDown(activeView, event) {
          if (activeView.composing || event.isComposing) {
            return false;
          }
          if (compositionRef.current?.guards(event)) {
            if (event.key === "Enter") {
              event.preventDefault();
              return true;
            }
            return false;
          }
          if (
            (event.metaKey || event.ctrlKey) &&
            !event.altKey &&
            event.key.toLowerCase() === "s"
          ) {
            event.preventDefault();
            onSaveShortcutRef.current();
            return true;
          }
          return false;
        },
        dispatchTransaction(tr) {
          const historyTr = isHistoryTransaction(tr);
          const nextState = applyRichEditorTransaction(view.state, tr);
          view.updateState(nextState);
          if (historyTr) {
            syncDomSelectionToState(view);
          }
          const nextEmpty = isDocEmpty(nextState.doc);
          setEmptyDoc(nextEmpty);
          syncPlaceholderAttr(view, placeholderRef.current);
          emitFormatState(nextState);

          if (tr.docChanged && !tr.getMeta(EXTERNAL_SYNC_META)) {
            const serialized = serializeRichDocToMarkdown(nextState.doc);
            lastEmittedMarkdownRef.current = serialized;
            onChangeRef.current(serialized);
          }
        },
      });

      viewRef.current = view;
      setEmptyDoc(isDocEmpty(initialState.doc));
      syncPlaceholderAttr(view, placeholder);
      emitFormatState(initialState);

      return () => {
        guard.dispose();
        if (compositionRef.current === guard) compositionRef.current = null;
        view.destroy();
        if (viewRef.current === view) viewRef.current = null;
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    useEffect(() => {
      const view = viewRef.current;
      if (view === null) return;
      view.dom.setAttribute("aria-label", ariaLabel);
      syncPlaceholderAttr(view, placeholder);
    }, [ariaLabel, placeholder]);

    useEffect(() => {
      const view = viewRef.current;
      if (view === null) return;
      if (value === lastEmittedMarkdownRef.current) return;

      lastEmittedMarkdownRef.current = value;
      const nextState = createRichEditorState(value, onSaveShortcutRef);
      view.updateState(nextState);
      setEmptyDoc(isDocEmpty(nextState.doc));
      syncPlaceholderAttr(view, placeholder);
      emitFormatState(nextState);
    }, [placeholder, value]);

    const handleScrollportMouseDown = (event: MouseEvent<HTMLDivElement>) => {
      if (event.target === event.currentTarget) {
        event.preventDefault();
        viewRef.current?.focus();
      }
    };

    return (
      <div className={css.richScrollport} onMouseDown={handleScrollportMouseDown}>
        <div ref={mountRef} className={css.richPaper} data-empty={emptyDoc ? "true" : "false"} />
      </div>
    );
  },
);
