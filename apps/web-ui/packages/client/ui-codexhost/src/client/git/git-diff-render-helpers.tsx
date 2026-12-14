/**
 * Shared Shiki syntax + word-diff span rendering helpers and inline AI comment
 * composer for both Split and Unified Git diff panes.
 */
import {
  useEffect,
  useId,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  Button,
  observeComposition,
  type CodeHighlighter,
  type HighlightSpan,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { DiffWordRange } from "./git-diff-parser.ts";
import type { GitDiffCommentPayload, GitDiffViewLabels } from "./git-types.ts";
import css from "./GitDiffView.module.css";

export interface CommentSelection {
  readonly side: "old" | "new";
  readonly anchorLine: number;
  readonly lineStart: number;
  readonly lineEnd: number;
}

interface HighlightSegment {
  readonly text: string;
  readonly style?: CSSProperties;
  readonly emphasized: boolean;
}

export function mergeSyntaxAndWordRanges(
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

export function renderHighlightedCodeLine(
  text: string,
  tone: "add" | "del" | "mod" | "context",
  spans: readonly HighlightSpan[] | undefined,
  wordRanges: readonly DiffWordRange[],
): ReactNode {
  if (text.length === 0) return "\u00A0";
  const segments = mergeSyntaxAndWordRanges(text, spans, wordRanges);
  const markClass = tone === "add" ? css.wordAdd : tone === "del" ? css.wordDel : css.wordMod;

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

export function buildDocumentSyntaxMaps(
  highlighter: CodeHighlighter,
  oldLines: readonly string[],
  newLines: readonly string[],
): {
  readonly oldMap: ReadonlyMap<number, readonly HighlightSpan[]>;
  readonly newMap: ReadonlyMap<number, readonly HighlightSpan[]>;
} {
  const oldMap = new Map<number, readonly HighlightSpan[]>();
  const newMap = new Map<number, readonly HighlightSpan[]>();

  if (oldLines.length > 0) {
    const highlighted = highlighter(oldLines.join("\n"));
    if (highlighted) {
      for (let i = 0; i < highlighted.length; i++) {
        oldMap.set(i + 1, highlighted[i]!);
      }
    }
  }
  if (newLines.length > 0) {
    const highlighted = highlighter(newLines.join("\n"));
    if (highlighted) {
      for (let i = 0; i < highlighted.length; i++) {
        newMap.set(i + 1, highlighted[i]!);
      }
    }
  }
  return { oldMap, newMap };
}

export interface InlineCommentComposerProps {
  readonly path: string;
  readonly selection: CommentSelection;
  readonly codeSnippet: string;
  readonly labels: GitDiffViewLabels;
  readonly onSubmit: (payload: GitDiffCommentPayload) => void;
  readonly onCancel: () => void;
}

export function InlineCommentComposer({
  path,
  selection,
  codeSnippet,
  labels,
  onSubmit,
  onCancel,
}: InlineCommentComposerProps): ReactNode {
  const [note, setNote] = useState("");
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const inputId = useId();

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    const tracker = observeComposition(document);
    compositionRef.current = tracker;
    return () => {
      tracker.dispose();
      if (compositionRef.current === tracker) compositionRef.current = null;
    };
  }, []);

  const rangeLabel =
    selection.lineStart === selection.lineEnd
      ? `L${selection.lineStart}`
      : `L${selection.lineStart}–L${selection.lineEnd}`;

  const submit = (): void => {
    const trimmed = note.trim();
    if (!trimmed) return;
    onSubmit({
      path,
      lineStart: selection.lineStart,
      lineEnd: selection.lineEnd,
      side: selection.side,
      codeSnippet,
      note: trimmed,
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || compositionRef.current?.guards(event.nativeEvent)) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      submit();
    }
  };

  return (
    <div
      className={css.commentBox}
      data-inline-comment-composer
      onClick={(event) => event.stopPropagation()}
    >
      <div className={css.commentMeta}>
        <span className={css.commentRangePill}>{rangeLabel}</span>
        <span className={css.commentHint}>{labels.commentRangeHint}</span>
      </div>
      <textarea
        ref={inputRef}
        id={inputId}
        className={css.commentInput}
        value={note}
        placeholder={labels.commentPlaceholder}
        rows={2}
        onChange={(event) => setNote(event.target.value)}
        onKeyDown={handleKeyDown}
      />
      <div className={css.commentActions}>
        <Button size="sm" variant="ghost" onClick={onCancel}>
          {labels.cancel}
        </Button>
        <Button size="sm" variant="primary" disabled={note.trim().length === 0} onClick={submit}>
          {labels.sendToChat}
        </Button>
      </div>
    </div>
  );
}
