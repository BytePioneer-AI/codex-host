import {
  memo,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react";
import {
  Button,
  FileTypeIcon,
  Tooltip,
  languageForPath,
  useCodeHighlighter,
  type CodeHighlighter,
  type HighlightSpan,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  annotateHunkWordDiffs,
  buildSplitRows,
  computeContextGaps,
  DEFAULT_EXPAND_STEP,
  expandContextRange,
  parseUnifiedPatch,
  splitContentLines,
  type AnnotatedDiffLine,
  type ContextGap,
  type DiffHunk,
  type DiffLine,
  type DiffLineKind,
  type DiffWordRange,
  type SplitDiffCell,
  type SplitDiffRow,
} from "./git-diff-parser.ts";
import {
  ChevronLeftIcon,
  DiffEmptyIcon,
  NextHunkIcon,
  PrevHunkIcon,
  StageIcon,
} from "./git-workbench-icons.tsx";
import type {
  GitDiffCommentPayload,
  GitDiffViewLabels,
  GitDiffViewProps,
  GitFileStatus,
} from "./git-types.ts";
import css from "./GitDiffView.module.css";

const DEFAULT_LABELS: GitDiffViewLabels = {
  back: "Back",
  unified: "Unified",
  split: "Split",
  viewModeAria: "Diff view mode",
  emptyTitle: "No file selected",
  emptyDescription: "Choose a changed file or commit file to inspect its diff.",
  loading: "Loading diff…",
  errorTitle: "Failed to load diff",
  binaryTitle: "Binary file",
  binaryDescription: "Text diff preview is not available for binary files.",
  tooLargeTitle: "Diff hidden for performance",
  tooLargeDescription: (totalLines: number) =>
    `This diff spans ${totalLines.toLocaleString()} lines and was paused to keep the editor responsive.`,
  forceLoad: "Load full diff",
  noChanges: "No textual changes in this file.",
  expandUp: (count: number) => `Expand ${count} lines above`,
  expandDown: (count: number) => `Expand ${count} lines below`,
  expandAll: (count: number) => `Expand all ${count} lines`,
  addCommentAria: "Add inline comment for AI",
  commentRangeHint: "Shift-click another line number to select a range",
  commentPlaceholder: "Describe what to change or ask AI about these lines…",
  sendToChat: "Send to AI",
  cancel: "Cancel",
  scopeStaged: "Staged",
  scopeUnstaged: "Working tree",
  scopeCommit: "Commit",
  statusLabels: {
    added: "A",
    modified: "M",
    deleted: "D",
    renamed: "R",
    copied: "C",
    untracked: "U",
    conflicted: "!",
  },
  oldSideLabel: "Old",
  newSideLabel: "New",
  prevChange: "Previous change",
  nextChange: "Next change",
};

interface CommentSelection {
  readonly side: "old" | "new";
  readonly anchorLine: number;
  readonly lineStart: number;
  readonly lineEnd: number;
}

interface GapExpansionState {
  readonly topLines: readonly DiffLine[];
  readonly bottomLines: readonly DiffLine[];
  readonly remaining: {
    readonly oldStart: number;
    readonly oldEnd: number;
    readonly newStart: number;
    readonly newEnd: number;
    readonly lineCount: number;
  } | null;
}

interface HighlightSegment {
  readonly text: string;
  readonly style?: CSSProperties;
  readonly emphasized: boolean;
}

function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(" ");
}

function splitPathParts(path: string): { dir: string; name: string } {
  const idx = path.lastIndexOf("/");
  if (idx < 0) return { dir: "", name: path };
  return { dir: path.slice(0, idx + 1), name: path.slice(idx + 1) };
}

/**
 * Intersect Shiki syntax-highlighted spans with inline word-diff ranges in O(spans + ranges).
 */
function mergeSyntaxAndWordRanges(
  text: string,
  spans: readonly HighlightSpan[] | undefined,
  wordRanges: readonly DiffWordRange[],
): HighlightSegment[] {
  const baseSpans: readonly { text: string; style?: CSSProperties }[] =
    spans !== undefined && spans.length > 0 ? spans : [{ text }];

  if (wordRanges.length === 0) {
    return baseSpans.map((span) =>
      span.style === undefined
        ? { text: span.text, emphasized: false }
        : { text: span.text, style: span.style, emphasized: false },
    );
  }

  const output: HighlightSegment[] = [];
  let cursor = 0;
  let rangeIdx = 0;

  for (const span of baseSpans) {
    const spanStart = cursor;
    const spanEnd = spanStart + span.text.length;
    let pos = spanStart;

    while (rangeIdx < wordRanges.length && wordRanges[rangeIdx]!.end <= spanStart) {
      rangeIdx += 1;
    }

    let localRangeIdx = rangeIdx;
    while (pos < spanEnd) {
      const range = wordRanges[localRangeIdx];
      if (range === undefined || range.start >= spanEnd) {
        const chunk = span.text.slice(pos - spanStart);
        if (chunk.length > 0) {
          output.push(
            span.style === undefined
              ? { text: chunk, emphasized: false }
              : { text: chunk, style: span.style, emphasized: false },
          );
        }
        break;
      }

      if (pos < range.start) {
        const end = Math.min(range.start, spanEnd);
        const chunk = span.text.slice(pos - spanStart, end - spanStart);
        if (chunk.length > 0) {
          output.push(
            span.style === undefined
              ? { text: chunk, emphasized: false }
              : { text: chunk, style: span.style, emphasized: false },
          );
        }
        pos = end;
        continue;
      }

      const end = Math.min(range.end, spanEnd);
      const chunk = span.text.slice(pos - spanStart, end - spanStart);
      if (chunk.length > 0) {
        output.push(
          span.style === undefined
            ? { text: chunk, emphasized: true }
            : { text: chunk, style: span.style, emphasized: true },
        );
      }
      pos = end;
      if (pos >= range.end) {
        localRangeIdx += 1;
      }
    }

    cursor = spanEnd;
  }

  return output;
}

function renderCodeLine(
  text: string,
  kind: DiffLineKind,
  spans: readonly HighlightSpan[] | undefined,
  wordRanges: readonly DiffWordRange[],
): ReactNode {
  if (text.length === 0) return "\u00A0";
  const segments = mergeSyntaxAndWordRanges(text, spans, wordRanges);
  const markClass = kind === "add" ? css.wordAdd : css.wordDel;
  return segments.map((seg, idx) =>
    seg.emphasized ? (
      <mark key={idx} className={markClass} style={seg.style}>
        {seg.text}
      </mark>
    ) : seg.style !== undefined ? (
      <span key={idx} style={seg.style}>
        {seg.text}
      </span>
    ) : (
      seg.text
    ),
  );
}

/**
 * Build line-number -> HighlightSpan[] lookup maps for old and new file sides.
 * Uses full file content when within Shiki's tokenization budget, and falls back to
 * per-hunk highlighting so large files still retain syntax coloring inside changed hunks.
 */
function buildSyntaxMaps(
  highlighter: CodeHighlighter,
  hunks: readonly DiffHunk[],
  oldContent: string | undefined,
  newContent: string | undefined,
): {
  oldMap: ReadonlyMap<number, readonly HighlightSpan[]>;
  newMap: ReadonlyMap<number, readonly HighlightSpan[]>;
} {
  const oldMap = new Map<number, readonly HighlightSpan[]>();
  const newMap = new Map<number, readonly HighlightSpan[]>();

  const oldFull = oldContent !== undefined ? highlighter(oldContent) : undefined;
  if (oldFull !== undefined) {
    for (let i = 0; i < oldFull.length; i++) {
      oldMap.set(i + 1, oldFull[i]!);
    }
  } else {
    for (const hunk of hunks) {
      const hunkOldLines = hunk.lines.filter((line) => line.oldLine !== null);
      if (hunkOldLines.length === 0) continue;
      const highlighted = highlighter(hunkOldLines.map((line) => line.text).join("\n"));
      if (highlighted === undefined) continue;
      for (let i = 0; i < hunkOldLines.length; i++) {
        const lineNo = hunkOldLines[i]!.oldLine;
        const spans = highlighted[i];
        if (lineNo !== null && spans !== undefined) oldMap.set(lineNo, spans);
      }
    }
  }

  const newFull = newContent !== undefined ? highlighter(newContent) : undefined;
  if (newFull !== undefined) {
    for (let i = 0; i < newFull.length; i++) {
      newMap.set(i + 1, newFull[i]!);
    }
  } else {
    for (const hunk of hunks) {
      const hunkNewLines = hunk.lines.filter((line) => line.newLine !== null);
      if (hunkNewLines.length === 0) continue;
      const highlighted = highlighter(hunkNewLines.map((line) => line.text).join("\n"));
      if (highlighted === undefined) continue;
      for (let i = 0; i < hunkNewLines.length; i++) {
        const lineNo = hunkNewLines[i]!.newLine;
        const spans = highlighted[i];
        if (lineNo !== null && spans !== undefined) newMap.set(lineNo, spans);
      }
    }
  }

  return { oldMap, newMap };
}

/* ── Inline Comment Composer (isolated state so typing never re-renders code rows) ── */

interface InlineCommentComposerProps {
  readonly path: string;
  readonly selection: CommentSelection;
  readonly labels: GitDiffViewLabels;
  readonly onSubmit: (note: string) => void;
  readonly onCancel: () => void;
}

const InlineCommentComposer = memo(function InlineCommentComposer({
  path,
  selection,
  labels,
  onSubmit,
  onCancel,
}: InlineCommentComposerProps): ReactNode {
  const [note, setNote] = useState("");
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, [selection.side, selection.lineStart, selection.lineEnd]);

  const anchorLabel =
    selection.lineStart === selection.lineEnd
      ? `${path}:L${selection.lineStart}`
      : `${path}:L${selection.lineStart}-L${selection.lineEnd}`;

  const submit = () => {
    const trimmed = note.trim();
    if (!trimmed) return;
    onSubmit(trimmed);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
      return;
    }
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      submit();
    }
  };

  return (
    <div className={css.commentRow}>
      <div className={css.commentCard}>
        <div className={css.commentHeader}>
          <span className={css.commentAnchor}>
            <span>{anchorLabel}</span>
            <span className={css.commentSideBadge}>
              {selection.side === "old" ? labels.oldSideLabel : labels.newSideLabel}
            </span>
          </span>
          <span className={css.commentHint}>{labels.commentRangeHint}</span>
        </div>
        <textarea
          ref={inputRef}
          className={css.commentTextarea}
          value={note}
          onChange={(event) => {
            setNote(event.target.value);
          }}
          onKeyDown={handleKeyDown}
          placeholder={labels.commentPlaceholder}
          rows={3}
        />
        <div className={css.commentFooter}>
          <Button variant="ghost" size="sm" onClick={onCancel}>
            {labels.cancel}
          </Button>
          <Button variant="primary" size="sm" disabled={note.trim().length === 0} onClick={submit}>
            {labels.sendToChat}
          </Button>
        </div>
      </div>
    </div>
  );
});

/* ── Hunk Separator / Context Expand Bar ─────────────────────────────────── */

interface HunkSeparatorRowProps {
  readonly gap: ContextGap | null;
  readonly remainingCount: number;
  readonly hunkHeader?: string;
  readonly sectionHeading?: string;
  readonly labels: GitDiffViewLabels;
  readonly onExpand?: (direction: "up" | "down" | "all") => void;
}

const HunkSeparatorRow = memo(function HunkSeparatorRow({
  gap,
  remainingCount,
  hunkHeader,
  sectionHeading,
  labels,
  onExpand,
}: HunkSeparatorRowProps): ReactNode {
  const canExpand = gap !== null && remainingCount > 0 && onExpand !== undefined;
  if (!canExpand && !hunkHeader) return null;

  const step = Math.min(DEFAULT_EXPAND_STEP, remainingCount);
  const showStepButtons = remainingCount > DEFAULT_EXPAND_STEP;

  return (
    <div className={css.hunkBar}>
      <div className={css.hunkActions}>
        {canExpand && gap.position === "start" && (
          <>
            {showStepButtons && (
              <button
                type="button"
                className={css.expandBtn}
                onClick={() => {
                  onExpand("up");
                }}
              >
                <PrevHunkIcon size={12} />
                <span>{labels.expandUp(step)}</span>
              </button>
            )}
            <button
              type="button"
              className={css.expandBtn}
              onClick={() => {
                onExpand("all");
              }}
            >
              {labels.expandAll(remainingCount)}
            </button>
          </>
        )}

        {canExpand && gap.position === "between" && (
          <>
            {showStepButtons && (
              <button
                type="button"
                className={css.expandBtn}
                onClick={() => {
                  onExpand("down");
                }}
              >
                <NextHunkIcon size={12} />
                <span>{labels.expandDown(step)}</span>
              </button>
            )}
            <button
              type="button"
              className={css.expandBtn}
              onClick={() => {
                onExpand("all");
              }}
            >
              {labels.expandAll(remainingCount)}
            </button>
            {showStepButtons && (
              <button
                type="button"
                className={css.expandBtn}
                onClick={() => {
                  onExpand("up");
                }}
              >
                <PrevHunkIcon size={12} />
                <span>{labels.expandUp(step)}</span>
              </button>
            )}
          </>
        )}

        {canExpand && gap.position === "end" && (
          <>
            {showStepButtons && (
              <button
                type="button"
                className={css.expandBtn}
                onClick={() => {
                  onExpand("down");
                }}
              >
                <NextHunkIcon size={12} />
                <span>{labels.expandDown(step)}</span>
              </button>
            )}
            <button
              type="button"
              className={css.expandBtn}
              onClick={() => {
                onExpand("all");
              }}
            >
              {labels.expandAll(remainingCount)}
            </button>
          </>
        )}
      </div>

      {(hunkHeader || sectionHeading) && (
        <div className={css.hunkMeta}>
          {hunkHeader && <span>{hunkHeader}</span>}
          {sectionHeading && <span className={css.hunkHeading}>{sectionHeading}</span>}
        </div>
      )}
    </div>
  );
});

/* ── Unified Diff Row ────────────────────────────────────────────────────── */

interface UnifiedLineRowProps {
  readonly line: AnnotatedDiffLine;
  readonly spans: readonly HighlightSpan[] | undefined;
  readonly selected: boolean;
  readonly navHighlighted: boolean;
  readonly canComment: boolean;
  readonly addCommentAria: string;
  readonly onPickLine?: (side: "old" | "new", lineNumber: number, shiftKey: boolean) => void;
}

const UnifiedLineRow = memo(function UnifiedLineRow({
  line,
  spans,
  selected,
  navHighlighted,
  canComment,
  addCommentAria,
  onPickLine,
}: UnifiedLineRowProps): ReactNode {
  const primarySide: "old" | "new" = line.kind === "del" ? "old" : "new";
  const primaryLine = primarySide === "old" ? line.oldLine : line.newLine;
  const sign = line.kind === "add" ? "+" : line.kind === "del" ? "-" : " ";

  const handlePick = (
    event: MouseEvent<HTMLButtonElement>,
    side: "old" | "new",
    lineNumber: number | null,
  ) => {
    if (!canComment || onPickLine === undefined || lineNumber === null) return;
    onPickLine(side, lineNumber, event.shiftKey);
  };

  return (
    <div
      className={css.unifiedRow}
      data-kind={line.kind}
      data-selected={selected || undefined}
      data-nav-focus={navHighlighted || undefined}
    >
      <div className={css.actionCell}>
        {canComment && primaryLine !== null && (
          <button
            type="button"
            className={css.gutterCommentBtn}
            aria-label={addCommentAria}
            title={addCommentAria}
            onClick={(event) => {
              handlePick(event, primarySide, primaryLine);
            }}
          >
            <StageIcon size={11} />
          </button>
        )}
      </div>

      {canComment && line.oldLine !== null ? (
        <button
          type="button"
          className={cx(css.lineNumCell, css.lineNumClickable)}
          onClick={(event) => {
            handlePick(event, "old", line.oldLine);
          }}
        >
          {line.oldLine}
        </button>
      ) : (
        <span className={css.lineNumCell} aria-hidden="true">
          {line.oldLine ?? ""}
        </span>
      )}

      {canComment && line.newLine !== null ? (
        <button
          type="button"
          className={cx(css.lineNumCell, css.lineNumGutterEnd, css.lineNumClickable)}
          onClick={(event) => {
            handlePick(event, "new", line.newLine);
          }}
        >
          {line.newLine}
        </button>
      ) : (
        <span className={cx(css.lineNumCell, css.lineNumGutterEnd)} aria-hidden="true">
          {line.newLine ?? ""}
        </span>
      )}

      <span className={css.signCell} data-kind={line.kind} aria-hidden="true">
        {sign}
      </span>

      <div className={css.codeCell}>
        {renderCodeLine(line.text, line.kind, spans, line.wordRanges)}
        {line.noNewline && <span className={css.noNewlineBadge}>EOF</span>}
      </div>
    </div>
  );
});

/* ── Split Diff Row ──────────────────────────────────────────────────────── */

interface SplitLineRowProps {
  readonly row: SplitDiffRow;
  readonly leftSpans: readonly HighlightSpan[] | undefined;
  readonly rightSpans: readonly HighlightSpan[] | undefined;
  readonly leftSelected: boolean;
  readonly rightSelected: boolean;
  readonly navHighlighted: boolean;
  readonly canComment: boolean;
  readonly addCommentAria: string;
  readonly onPickLine?: (side: "old" | "new", lineNumber: number, shiftKey: boolean) => void;
}

const SplitLineRow = memo(function SplitLineRow({
  row,
  leftSpans,
  rightSpans,
  leftSelected,
  rightSelected,
  navHighlighted,
  canComment,
  addCommentAria,
  onPickLine,
}: SplitLineRowProps): ReactNode {
  const renderCell = (
    cell: SplitDiffCell | null,
    side: "old" | "new",
    spans: readonly HighlightSpan[] | undefined,
    selected: boolean,
  ): ReactNode => {
    if (cell === null) {
      return <div className={cx(css.splitCell, css.splitCellEmpty)} aria-hidden="true" />;
    }
    const sign = cell.kind === "add" ? "+" : cell.kind === "del" ? "-" : " ";
    return (
      <div className={css.splitCell} data-kind={cell.kind} data-selected={selected || undefined}>
        <div className={css.actionCell}>
          {canComment && (
            <button
              type="button"
              className={css.gutterCommentBtn}
              aria-label={addCommentAria}
              title={addCommentAria}
              onClick={(event) => {
                onPickLine?.(side, cell.lineNumber, event.shiftKey);
              }}
            >
              <StageIcon size={11} />
            </button>
          )}
        </div>

        {canComment ? (
          <button
            type="button"
            className={cx(css.lineNumCell, css.lineNumGutterEnd, css.lineNumClickable)}
            onClick={(event) => {
              onPickLine?.(side, cell.lineNumber, event.shiftKey);
            }}
          >
            {cell.lineNumber}
          </button>
        ) : (
          <span className={cx(css.lineNumCell, css.lineNumGutterEnd)} aria-hidden="true">
            {cell.lineNumber}
          </span>
        )}

        <span className={css.signCell} data-kind={cell.kind} aria-hidden="true">
          {sign}
        </span>

        <div className={css.splitCodeCell}>
          {renderCodeLine(cell.text, cell.kind, spans, cell.wordRanges)}
          {cell.noNewline && <span className={css.noNewlineBadge}>EOF</span>}
        </div>
      </div>
    );
  };

  return (
    <div className={css.splitRow} data-nav-focus={navHighlighted || undefined}>
      {renderCell(row.left, "old", leftSpans, leftSelected)}
      {renderCell(row.right, "new", rightSpans, rightSelected)}
    </div>
  );
});

/* ── Main GitDiffView Component ──────────────────────────────────────────── */

interface RenderableBlock {
  readonly key: string;
  readonly type: "gap" | "lines";
  readonly gap?: ContextGap | null;
  readonly remainingCount?: number;
  readonly hunkHeader?: string;
  readonly sectionHeading?: string;
  readonly lines?: readonly AnnotatedDiffLine[];
  readonly splitRows?: readonly SplitDiffRow[];
}

function contextLinesToSplitRows(lines: readonly DiffLine[]): SplitDiffRow[] {
  return lines.map((line) => ({
    left: {
      kind: "context",
      lineNumber: line.oldLine ?? 0,
      text: line.text,
      wordRanges: [],
    },
    right: {
      kind: "context",
      lineNumber: line.newLine ?? 0,
      text: line.text,
      wordRanges: [],
    },
  }));
}

function formatScopeLabel(
  scope: "staged" | "unstaged" | "commit" | "head",
  commitSha: string | undefined,
  labels: GitDiffViewLabels,
): string {
  if (scope === "staged") return labels.scopeStaged;
  if (scope === "unstaged" || scope === "head") return labels.scopeUnstaged;
  return commitSha ? `${labels.scopeCommit} ${commitSha.slice(0, 7)}` : labels.scopeCommit;
}

function statusLetter(status: GitFileStatus, labels: GitDiffViewLabels): string {
  return labels.statusLabels[status] ?? status.slice(0, 1).toUpperCase();
}

function computeChangeAnchors(
  blocks: readonly RenderableBlock[],
  mode: "unified" | "split",
): { readonly total: number; readonly anchors: ReadonlyMap<string, number> } {
  const anchors = new Map<string, number>();
  let total = 0;

  for (const block of blocks) {
    if (block.type !== "lines") continue;
    let inCluster = false;

    if (mode === "split") {
      const rows = block.splitRows ?? [];
      for (let idx = 0; idx < rows.length; idx++) {
        const row = rows[idx]!;
        const isChange =
          (row.left !== null && row.left.kind !== "context") ||
          (row.right !== null && row.right.kind !== "context");
        if (isChange) {
          if (!inCluster) {
            anchors.set(`${block.key}:${idx}`, total);
            total += 1;
            inCluster = true;
          }
        } else {
          inCluster = false;
        }
      }
    } else {
      const lines = block.lines ?? [];
      for (let idx = 0; idx < lines.length; idx++) {
        const line = lines[idx]!;
        if (line.kind !== "context") {
          if (!inCluster) {
            anchors.set(`${block.key}:${idx}`, total);
            total += 1;
            inCluster = true;
          }
        } else {
          inCluster = false;
        }
      }
    }
  }

  return { total, anchors };
}

export function GitDiffView({
  diff,
  loading,
  error,
  mode,
  onModeChange,
  onForceLoad,
  onSendCommentToChat,
  onBack,
  compactHeader = false,
  labels: labelOverrides,
}: GitDiffViewProps): ReactNode {
  const modeSwitchId = useId();
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const navFlashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const labels = useMemo<GitDiffViewLabels>(
    () => ({
      ...DEFAULT_LABELS,
      ...labelOverrides,
      statusLabels: {
        ...DEFAULT_LABELS.statusLabels,
        ...labelOverrides?.statusLabels,
      },
    }),
    [labelOverrides],
  );

  const diffIdentity = diff
    ? `${diff.scope}:${diff.commitSha ?? ""}:${diff.path}:${diff.patch.length}:${diff.tooLarge}`
    : "";

  const [expansions, setExpansions] = useState<Readonly<Record<string, GapExpansionState>>>({});
  const [commentSelection, setCommentSelection] = useState<CommentSelection | null>(null);
  const [activeChangeIndex, setActiveChangeIndex] = useState<number>(0);
  const [flashedChangeIndex, setFlashedChangeIndex] = useState<number | null>(null);

  // Reset per-file transient state when switching diffs.
  useEffect(() => {
    setExpansions({});
    setCommentSelection(null);
    setActiveChangeIndex(0);
    setFlashedChangeIndex(null);
  }, [diffIdentity]);

  useEffect(() => {
    return () => {
      if (navFlashTimerRef.current !== null) clearTimeout(navFlashTimerRef.current);
    };
  }, []);

  const language = useMemo(
    () => (diff?.path !== undefined ? languageForPath(diff.path) : undefined),
    [diff?.path],
  );
  const highlighter = useCodeHighlighter(language);

  const oldContentLines = useMemo(
    () => (diff?.oldContent !== undefined ? splitContentLines(diff.oldContent) : undefined),
    [diff?.oldContent],
  );
  const newContentLines = useMemo(
    () => (diff?.newContent !== undefined ? splitContentLines(diff.newContent) : undefined),
    [diff?.newContent],
  );

  const hunks = useMemo(
    () => (diff && !diff.binary && !diff.tooLarge ? parseUnifiedPatch(diff.patch) : []),
    [diff],
  );

  const annotatedHunks = useMemo(() => hunks.map((hunk) => annotateHunkWordDiffs(hunk)), [hunks]);
  const splitHunks = useMemo(() => hunks.map((hunk) => buildSplitRows(hunk)), [hunks]);

  const gaps = useMemo(
    () => computeContextGaps(hunks, oldContentLines?.length ?? 0, newContentLines?.length ?? 0),
    [hunks, oldContentLines, newContentLines],
  );

  const syntaxMaps = useMemo(
    () => buildSyntaxMaps(highlighter, hunks, diff?.oldContent, diff?.newContent),
    [highlighter, hunks, diff?.oldContent, diff?.newContent],
  );

  const handleExpandGap = useCallback(
    (gap: ContextGap, direction: "up" | "down" | "all") => {
      setExpansions((prev) => {
        const current = prev[gap.id];
        const bounds = current?.remaining ?? {
          oldStart: gap.oldStart,
          oldEnd: gap.oldEnd,
          newStart: gap.newStart,
          newEnd: gap.newEnd,
          lineCount: gap.lineCount,
        };
        if (bounds.lineCount <= 0) return prev;

        const result = expandContextRange({
          oldLines: oldContentLines,
          newLines: newContentLines,
          oldStart: bounds.oldStart,
          oldEnd: bounds.oldEnd,
          newStart: bounds.newStart,
          newEnd: bounds.newEnd,
          count: DEFAULT_EXPAND_STEP,
          direction,
        });

        const existingTop = current?.topLines ?? [];
        const existingBottom = current?.bottomLines ?? [];
        const nextTop = direction === "up" ? existingTop : [...existingTop, ...result.lines];
        const nextBottom =
          direction === "up" ? [...result.lines, ...existingBottom] : existingBottom;

        return {
          ...prev,
          [gap.id]: {
            topLines: nextTop,
            bottomLines: nextBottom,
            remaining: result.remaining,
          },
        };
      });
    },
    [oldContentLines, newContentLines],
  );

  const canComment = onSendCommentToChat !== undefined;

  const handlePickLine = useCallback(
    (side: "old" | "new", lineNumber: number, shiftKey: boolean) => {
      if (!canComment) return;
      setCommentSelection((prev) => {
        if (shiftKey && prev !== null && prev.side === side) {
          return {
            side,
            anchorLine: prev.anchorLine,
            lineStart: Math.min(prev.anchorLine, lineNumber),
            lineEnd: Math.max(prev.anchorLine, lineNumber),
          };
        }
        return {
          side,
          anchorLine: lineNumber,
          lineStart: lineNumber,
          lineEnd: lineNumber,
        };
      });
    },
    [canComment],
  );

  // Build ordered render blocks combining hunks + any expanded context regions.
  const blocks = useMemo<readonly RenderableBlock[]>(() => {
    const out: RenderableBlock[] = [];

    const pushExpandedLines = (key: string, lines: readonly DiffLine[]) => {
      if (lines.length === 0) return;
      out.push({
        key,
        type: "lines",
        lines: lines.map((line) => ({ ...line, wordRanges: [] })),
        splitRows: contextLinesToSplitRows(lines),
      });
    };

    if (gaps.beforeFirst !== null) {
      const state = expansions[gaps.beforeFirst.id];
      const remaining =
        state === undefined ? gaps.beforeFirst.lineCount : (state.remaining?.lineCount ?? 0);
      if (state && state.topLines.length > 0) {
        pushExpandedLines(`${gaps.beforeFirst.id}-top`, state.topLines);
      }
      if (remaining > 0) {
        out.push({
          key: `${gaps.beforeFirst.id}-bar`,
          type: "gap",
          gap: gaps.beforeFirst,
          remainingCount: remaining,
        });
      }
      if (state && state.bottomLines.length > 0) {
        pushExpandedLines(`${gaps.beforeFirst.id}-bottom`, state.bottomLines);
      }
    }

    for (let i = 0; i < hunks.length; i++) {
      const hunk = hunks[i]!;
      const betweenGap = i > 0 ? (gaps.between[i - 1] ?? null) : null;

      if (i > 0) {
        const state = betweenGap !== null ? expansions[betweenGap.id] : undefined;
        const remaining =
          betweenGap === null
            ? 0
            : state === undefined
              ? betweenGap.lineCount
              : (state.remaining?.lineCount ?? 0);

        if (betweenGap !== null && state && state.topLines.length > 0) {
          pushExpandedLines(`${betweenGap.id}-top`, state.topLines);
        }

        const compactHeader = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
        if (betweenGap === null || remaining > 0) {
          out.push({
            key: `hunk-sep-${i}`,
            type: "gap",
            gap: betweenGap,
            remainingCount: remaining,
            hunkHeader: compactHeader,
            sectionHeading: hunk.sectionHeading,
          });
        }

        if (betweenGap !== null && state && state.bottomLines.length > 0) {
          pushExpandedLines(`${betweenGap.id}-bottom`, state.bottomLines);
        }
      } else if (hunk.sectionHeading) {
        const compactHeader = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
        out.push({
          key: `hunk-sep-0`,
          type: "gap",
          gap: null,
          remainingCount: 0,
          hunkHeader: compactHeader,
          sectionHeading: hunk.sectionHeading,
        });
      }

      out.push({
        key: `hunk-${i}`,
        type: "lines",
        lines: annotatedHunks[i]!,
        splitRows: splitHunks[i]!,
      });
    }

    if (gaps.afterLast !== null) {
      const state = expansions[gaps.afterLast.id];
      const remaining =
        state === undefined ? gaps.afterLast.lineCount : (state.remaining?.lineCount ?? 0);
      if (state && state.topLines.length > 0) {
        pushExpandedLines(`${gaps.afterLast.id}-top`, state.topLines);
      }
      if (remaining > 0) {
        out.push({
          key: `${gaps.afterLast.id}-bar`,
          type: "gap",
          gap: gaps.afterLast,
          remainingCount: remaining,
        });
      }
      if (state && state.bottomLines.length > 0) {
        pushExpandedLines(`${gaps.afterLast.id}-bottom`, state.bottomLines);
      }
    }

    return out;
  }, [annotatedHunks, expansions, gaps, hunks, splitHunks]);

  const changeNavigation = useMemo(() => computeChangeAnchors(blocks, mode), [blocks, mode]);
  const totalChanges = changeNavigation.total;

  useEffect(() => {
    if (totalChanges === 0) {
      setActiveChangeIndex(0);
    } else if (activeChangeIndex >= totalChanges) {
      setActiveChangeIndex(totalChanges - 1);
    }
  }, [activeChangeIndex, totalChanges]);

  const navigateChange = useCallback(
    (delta: -1 | 1) => {
      if (totalChanges === 0) return;
      const nextIndex = (activeChangeIndex + delta + totalChanges) % totalChanges;
      setActiveChangeIndex(nextIndex);
      setFlashedChangeIndex(nextIndex);
      if (navFlashTimerRef.current !== null) clearTimeout(navFlashTimerRef.current);
      navFlashTimerRef.current = setTimeout(() => {
        setFlashedChangeIndex(null);
      }, 900);

      const scroller = scrollerRef.current;
      if (!scroller) return;
      const target = scroller.querySelector<HTMLElement>(`[data-change-index="${nextIndex}"]`);
      if (!target) return;
      const scrollerRect = scroller.getBoundingClientRect();
      const targetRect = target.getBoundingClientRect();
      const targetTop = targetRect.top - scrollerRect.top + scroller.scrollTop;
      const desiredTop = Math.max(0, targetTop - scroller.clientHeight * 0.25);
      scroller.scrollTo({ top: desiredTop, behavior: "smooth" });
    },
    [activeChangeIndex, totalChanges],
  );

  // Extract the exact code snippet for the currently selected line range.
  const extractSnippet = useCallback(
    (selection: CommentSelection): string => {
      const sourceLines = selection.side === "old" ? oldContentLines : newContentLines;
      if (sourceLines !== undefined && sourceLines.length >= selection.lineEnd) {
        return sourceLines.slice(selection.lineStart - 1, selection.lineEnd).join("\n");
      }

      const collected: { lineNumber: number; text: string }[] = [];
      for (const block of blocks) {
        if (block.type !== "lines" || !block.lines) continue;
        for (const line of block.lines) {
          const lineNo = selection.side === "old" ? line.oldLine : line.newLine;
          if (lineNo !== null && lineNo >= selection.lineStart && lineNo <= selection.lineEnd) {
            collected.push({ lineNumber: lineNo, text: line.text });
          }
        }
      }
      collected.sort((a, b) => a.lineNumber - b.lineNumber);
      return collected.map((item) => item.text).join("\n");
    },
    [blocks, newContentLines, oldContentLines],
  );

  const handleSubmitComment = useCallback(
    (note: string) => {
      if (!diff || !commentSelection || !onSendCommentToChat) return;
      const payload: GitDiffCommentPayload = {
        path: diff.path,
        lineStart: commentSelection.lineStart,
        lineEnd: commentSelection.lineEnd,
        side: commentSelection.side,
        codeSnippet: extractSnippet(commentSelection),
        note,
      };
      onSendCommentToChat(payload);
      setCommentSelection(null);
    },
    [commentSelection, diff, extractSnippet, onSendCommentToChat],
  );

  const handleCancelComment = useCallback(() => {
    setCommentSelection(null);
  }, []);

  const maxLineNumber = useMemo(() => {
    let max = 99;
    for (const hunk of hunks) {
      max = Math.max(max, hunk.oldStart + hunk.oldLines, hunk.newStart + hunk.newLines);
    }
    if (oldContentLines) max = Math.max(max, oldContentLines.length);
    if (newContentLines) max = Math.max(max, newContentLines.length);
    return max;
  }, [hunks, newContentLines, oldContentLines]);

  const gutterStyle = useMemo<CSSProperties>(() => {
    const digits = Math.max(3, String(maxLineNumber).length);
    return { "--git-gutter-w": `${digits * 8 + 14}px` } as CSSProperties;
  }, [maxLineNumber]);

  const renderHeader = (): ReactNode => {
    if (!diff) return null;
    const isRenamed = diff.originalPath !== undefined && diff.originalPath !== diff.path;
    const pathParts = splitPathParts(diff.path);
    const showHunkNav = !loading && !error && !diff.binary && !diff.tooLarge && totalChanges > 0;

    return (
      <header className={compactHeader ? `${css.header} ${css.headerCompact}` : css.header}>
        <div className={css.headerLeft}>
          {onBack !== undefined && (
            <button type="button" className={css.backButton} onClick={onBack}>
              <ChevronLeftIcon size={14} />
              <span>{labels.back}</span>
            </button>
          )}
          {!compactHeader && <FileTypeIcon path={diff.path} size={16} className={css.fileIcon} />}
          <div
            className={css.pathWrap}
            title={isRenamed ? `${diff.originalPath} → ${diff.path}` : diff.path}
          >
            {isRenamed ? (
              <>
                <span className={css.pathDir}>{diff.originalPath}</span>
                <span className={css.renameArrow} aria-hidden="true">
                  →
                </span>
                <span className={css.pathName}>{diff.path}</span>
              </>
            ) : (
              <>
                {pathParts.dir && <span className={css.pathDir}>{pathParts.dir}</span>}
                <span className={css.pathName}>{pathParts.name}</span>
              </>
            )}
          </div>
          {!compactHeader && (
            <>
              <span className={css.statusBadge} data-status={diff.status}>
                {statusLetter(diff.status, labels)}
              </span>
              <span className={css.scopeText}>
                {formatScopeLabel(diff.scope, diff.commitSha, labels)}
              </span>
            </>
          )}
        </div>

        <div className={css.headerRight}>
          {!diff.binary && (
            <span className={css.stats}>
              <span className={css.statAdd}>+{diff.additions}</span>
              <span className={css.statDel}>-{diff.deletions}</span>
            </span>
          )}

          {showHunkNav && (
            <div className={css.hunkNav} role="group" aria-label={labels.nextChange}>
              <Tooltip portal side="bottom" label={labels.prevChange}>
                <button
                  type="button"
                  className={css.hunkNavBtn}
                  aria-label={labels.prevChange}
                  onClick={() => navigateChange(-1)}
                >
                  <PrevHunkIcon size={13} />
                </button>
              </Tooltip>
              <span className={css.hunkCounter}>
                {Math.min(activeChangeIndex + 1, totalChanges)} / {totalChanges}
              </span>
              <Tooltip portal side="bottom" label={labels.nextChange}>
                <button
                  type="button"
                  className={css.hunkNavBtn}
                  aria-label={labels.nextChange}
                  onClick={() => navigateChange(1)}
                >
                  <NextHunkIcon size={13} />
                </button>
              </Tooltip>
            </div>
          )}

          <div role="tablist" aria-label={labels.viewModeAria} className={css.modeSwitch}>
            <button
              id={`${modeSwitchId}-unified`}
              type="button"
              role="tab"
              aria-selected={mode === "unified"}
              className={css.modeButton}
              onClick={() => {
                if (mode !== "unified") onModeChange("unified");
              }}
            >
              {labels.unified}
            </button>
            <button
              id={`${modeSwitchId}-split`}
              type="button"
              role="tab"
              aria-selected={mode === "split"}
              className={css.modeButton}
              onClick={() => {
                if (mode !== "split") onModeChange("split");
              }}
            >
              {labels.split}
            </button>
          </div>
        </div>
      </header>
    );
  };

  if (loading) {
    return (
      <section className={css.root} aria-busy="true" aria-label={labels.loading}>
        {renderHeader()}
        <div className={css.skeletonList}>
          <div className={css.skeletonBar} style={{ width: "44%" }} />
          <div className={css.skeletonBar} style={{ width: "78%" }} />
          <div className={css.skeletonBar} style={{ width: "62%" }} />
          <div className={css.skeletonBar} style={{ width: "86%" }} />
          <div className={css.skeletonBar} style={{ width: "51%" }} />
          <div className={css.skeletonBar} style={{ width: "72%" }} />
        </div>
      </section>
    );
  }

  if (error) {
    return (
      <section className={css.root}>
        {renderHeader()}
        <div className={css.stateBox}>
          <div className={cx(css.stateCard, css.errorCard)}>
            <h3 className={cx(css.stateTitle, css.errorTitle)}>{labels.errorTitle}</h3>
            <p className={css.stateDesc}>{error}</p>
          </div>
        </div>
      </section>
    );
  }

  if (!diff) {
    return (
      <section className={css.root}>
        <div className={css.stateBox}>
          <div className={css.emptyIconBadge} aria-hidden="true">
            <DiffEmptyIcon size={22} />
          </div>
          <h3 className={css.stateTitle}>{labels.emptyTitle}</h3>
          <p className={css.stateDesc}>{labels.emptyDescription}</p>
        </div>
      </section>
    );
  }

  if (diff.binary) {
    return (
      <section className={css.root}>
        {renderHeader()}
        <div className={css.stateBox}>
          <div className={css.stateCard}>
            <FileTypeIcon path={diff.path} size={32} />
            <h3 className={css.stateTitle}>{labels.binaryTitle}</h3>
            <p className={css.stateDesc}>{diff.truncatedReason ?? labels.binaryDescription}</p>
          </div>
        </div>
      </section>
    );
  }

  if (diff.tooLarge) {
    return (
      <section className={css.root}>
        {renderHeader()}
        <div className={css.stateBox}>
          <div className={css.stateCard}>
            <h3 className={css.stateTitle}>{labels.tooLargeTitle}</h3>
            <p className={css.stateDesc}>
              {diff.truncatedReason ?? labels.tooLargeDescription(diff.totalLines)}
            </p>
            {onForceLoad !== undefined && (
              <Button variant="primary" size="sm" onClick={onForceLoad}>
                {labels.forceLoad}
              </Button>
            )}
          </div>
        </div>
      </section>
    );
  }

  if (hunks.length === 0) {
    return (
      <section className={css.root}>
        {renderHeader()}
        <div className={css.stateBox}>
          <div className={css.stateCard}>
            <p className={css.stateDesc}>{diff.truncatedReason ?? labels.noChanges}</p>
          </div>
        </div>
      </section>
    );
  }

  let commentRendered = false;

  const isUnifiedLineSelected = (line: AnnotatedDiffLine): boolean => {
    if (commentSelection === null) return false;
    const lineNo = commentSelection.side === "old" ? line.oldLine : line.newLine;
    return (
      lineNo !== null && lineNo >= commentSelection.lineStart && lineNo <= commentSelection.lineEnd
    );
  };

  const shouldRenderCommentAfterUnified = (line: AnnotatedDiffLine): boolean => {
    if (commentRendered || commentSelection === null) return false;
    const lineNo = commentSelection.side === "old" ? line.oldLine : line.newLine;
    if (lineNo === commentSelection.lineEnd) {
      commentRendered = true;
      return true;
    }
    return false;
  };

  const shouldRenderCommentAfterSplit = (row: SplitDiffRow): boolean => {
    if (commentRendered || commentSelection === null) return false;
    const cell = commentSelection.side === "old" ? row.left : row.right;
    if (cell !== null && cell.lineNumber === commentSelection.lineEnd) {
      commentRendered = true;
      return true;
    }
    return false;
  };

  return (
    <section className={css.root}>
      {renderHeader()}
      <div ref={scrollerRef} className={css.scroller}>
        <div
          className={cx(css.diffTable, mode === "split" && css.diffTableSplit)}
          style={gutterStyle}
        >
          {blocks.map((block) => {
            if (block.type === "gap") {
              const gap = block.gap ?? null;
              return (
                <HunkSeparatorRow
                  key={block.key}
                  gap={gap}
                  remainingCount={block.remainingCount ?? 0}
                  hunkHeader={block.hunkHeader}
                  sectionHeading={block.sectionHeading}
                  labels={labels}
                  onExpand={
                    gap !== null
                      ? (direction) => {
                          handleExpandGap(gap, direction);
                        }
                      : undefined
                  }
                />
              );
            }

            if (mode === "split") {
              return (block.splitRows ?? []).map((row, rowIdx) => {
                const leftSelected =
                  commentSelection !== null &&
                  commentSelection.side === "old" &&
                  row.left !== null &&
                  row.left.lineNumber >= commentSelection.lineStart &&
                  row.left.lineNumber <= commentSelection.lineEnd;
                const rightSelected =
                  commentSelection !== null &&
                  commentSelection.side === "new" &&
                  row.right !== null &&
                  row.right.lineNumber >= commentSelection.lineStart &&
                  row.right.lineNumber <= commentSelection.lineEnd;
                const showComposer = shouldRenderCommentAfterSplit(row);
                const changeIndex = changeNavigation.anchors.get(`${block.key}:${rowIdx}`);

                return (
                  <div
                    key={`${block.key}-s-${rowIdx}`}
                    data-change-index={changeIndex !== undefined ? changeIndex : undefined}
                  >
                    <SplitLineRow
                      row={row}
                      leftSpans={
                        row.left !== null ? syntaxMaps.oldMap.get(row.left.lineNumber) : undefined
                      }
                      rightSpans={
                        row.right !== null ? syntaxMaps.newMap.get(row.right.lineNumber) : undefined
                      }
                      leftSelected={leftSelected}
                      rightSelected={rightSelected}
                      navHighlighted={
                        changeIndex !== undefined && flashedChangeIndex === changeIndex
                      }
                      canComment={canComment}
                      addCommentAria={labels.addCommentAria}
                      onPickLine={canComment ? handlePickLine : undefined}
                    />
                    {showComposer && commentSelection !== null && (
                      <InlineCommentComposer
                        path={diff.path}
                        selection={commentSelection}
                        labels={labels}
                        onSubmit={handleSubmitComment}
                        onCancel={handleCancelComment}
                      />
                    )}
                  </div>
                );
              });
            }

            return (block.lines ?? []).map((line, lineIdx) => {
              const spans =
                line.kind === "del"
                  ? line.oldLine !== null
                    ? syntaxMaps.oldMap.get(line.oldLine)
                    : undefined
                  : line.newLine !== null
                    ? syntaxMaps.newMap.get(line.newLine)
                    : line.oldLine !== null
                      ? syntaxMaps.oldMap.get(line.oldLine)
                      : undefined;
              const showComposer = shouldRenderCommentAfterUnified(line);
              const changeIndex = changeNavigation.anchors.get(`${block.key}:${lineIdx}`);

              return (
                <div
                  key={`${block.key}-u-${lineIdx}`}
                  data-change-index={changeIndex !== undefined ? changeIndex : undefined}
                >
                  <UnifiedLineRow
                    line={line}
                    spans={spans}
                    selected={isUnifiedLineSelected(line)}
                    navHighlighted={changeIndex !== undefined && flashedChangeIndex === changeIndex}
                    canComment={canComment}
                    addCommentAria={labels.addCommentAria}
                    onPickLine={canComment ? handlePickLine : undefined}
                  />
                  {showComposer && commentSelection !== null && (
                    <InlineCommentComposer
                      path={diff.path}
                      selection={commentSelection}
                      labels={labels}
                      onSubmit={handleSubmitComment}
                      onCancel={handleCancelComment}
                    />
                  )}
                </div>
              );
            });
          })}
        </div>
      </div>
    </section>
  );
}
