/**
 * Shared Shiki syntax + word-diff span rendering helpers and inline AI comment
 * composer for both Split and Unified Git diff panes.
 */
import {
  useEffect,
  useId,
  useLayoutEffect,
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
import { callRoomFeedback, isRoomFeedbackUnsupportedError } from "./room-feedback-api.ts";
import { useGitDiffFeedback } from "./room-feedback-context.ts";
import {
  applyRoomFeedbackPreviewResult,
  applyRoomFeedbackRequestFailure,
  beginRoomFeedbackPreview,
  beginRoomFeedbackSend,
  buildRoomFeedbackPreviewParams,
  buildRoomFeedbackSendParams,
  canConfirmRoomFeedbackSend,
  canDraftRoomFeedback,
  clearRoomFeedbackFlow,
  createRoomFeedbackFlowState,
  finishRoomFeedbackSend,
  isRoomFeedbackRangeEligible,
  roomFeedbackIdentityKey,
  roomFeedbackRequiresReselection,
  roomFeedbackSelectionKey,
  shouldAutoResubmitRoomFeedback,
  shouldClearRoomFeedback,
  type RoomFeedbackBlockKind,
  type RoomFeedbackFlowState,
} from "./room-feedback-model.ts";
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

function blockMessage(kind: RoomFeedbackBlockKind, labels: GitDiffViewLabels): string {
  switch (kind) {
    case "stale":
      return labels.feedbackStale;
    case "ambiguous":
      return labels.feedbackAmbiguous;
    case "unavailable":
      return labels.feedbackUnavailable;
    case "unknown":
      return labels.feedbackUnknown;
    case "unsupported":
      return labels.feedbackUnavailable;
    default:
      return labels.feedbackFailed;
  }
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
  const [flow, setFlow] = useState<RoomFeedbackFlowState>(createRoomFeedbackFlowState);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const inFlightRef = useRef(false);
  const requestGenRef = useRef(0);
  const selectionRef = useRef(selection);
  const inputId = useId();
  const feedback = useGitDiffFeedback();

  const identity = feedback.identity;
  const identityKey = identity ? roomFeedbackIdentityKey(identity) : undefined;
  const trimmedNote = note.trim();
  const selectionKey =
    identityKey === undefined
      ? undefined
      : roomFeedbackSelectionKey({
          identityKey,
          side: selection.side,
          lineStart: selection.lineStart,
          lineEnd: selection.lineEnd,
          note: trimmedNote,
        });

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

  useLayoutEffect(() => {
    return () => {
      requestGenRef.current += 1;
    };
  }, []);

  useLayoutEffect(() => {
    const reselected = selectionRef.current !== selection;
    selectionRef.current = selection;
    if (reselected || shouldClearRoomFeedback(flow, { identityKey, selectionKey })) {
      requestGenRef.current += 1;
      inFlightRef.current = false;
      setFlow(clearRoomFeedbackFlow());
    }
  }, [flow, identityKey, selectionKey, selection]);

  const rangeLabel =
    selection.lineStart === selection.lineEnd
      ? `L${selection.lineStart}`
      : `L${selection.lineStart}–L${selection.lineEnd}`;

  const quoteToChat = (): void => {
    if (!trimmedNote) return;
    onSubmit({
      path,
      lineStart: selection.lineStart,
      lineEnd: selection.lineEnd,
      side: selection.side,
      codeSnippet,
      note: trimmedNote,
    });
  };

  const draftForOwner = (): void => {
    if (inFlightRef.current || flow.phase === "previewing" || flow.phase === "sending") return;
    if (
      !identity ||
      !identityKey ||
      !selectionKey ||
      !canDraftRoomFeedback({
        identity,
        lineStart: selection.lineStart,
        lineEnd: selection.lineEnd,
        note: trimmedNote,
        phase: flow.phase,
        unsupported: feedback.unsupported,
      })
    ) {
      return;
    }
    const params = buildRoomFeedbackPreviewParams({
      identity,
      side: selection.side,
      lineStart: selection.lineStart,
      lineEnd: selection.lineEnd,
      note: trimmedNote,
    });
    if (!params) return;
    const next = beginRoomFeedbackPreview(flow, { identityKey, selectionKey });
    if (next.phase !== "previewing") return;
    const gen = ++requestGenRef.current;
    inFlightRef.current = true;
    setFlow(next);
    void callRoomFeedback(params)
      .then((result) => {
        if (requestGenRef.current !== gen) return;
        setFlow((current) => applyRoomFeedbackPreviewResult(current, result));
      })
      .catch((error: unknown) => {
        if (requestGenRef.current !== gen) return;
        const failed = applyRoomFeedbackRequestFailure(next, error, "preview");
        if (failed.block === "unsupported" || isRoomFeedbackUnsupportedError(error)) {
          feedback.onUnsupported();
        }
        setFlow(failed);
      })
      .finally(() => {
        if (requestGenRef.current === gen) inFlightRef.current = false;
      });
  };

  const confirmSend = (): void => {
    if (inFlightRef.current) return;
    if (!canConfirmRoomFeedbackSend(flow) || !flow.preview) return;
    const params = buildRoomFeedbackSendParams(flow.preview.previewId);
    if (!params) return;
    const next = beginRoomFeedbackSend(flow);
    if (next.phase !== "sending" || shouldAutoResubmitRoomFeedback(next)) return;
    const gen = ++requestGenRef.current;
    inFlightRef.current = true;
    setFlow(next);
    void finishRoomFeedbackSend(next, callRoomFeedback(params), {
      onReceipt: feedback.onReceipt,
      isCurrent: () => requestGenRef.current === gen,
      onSent: onCancel,
      onBlocked: setFlow,
    }).finally(() => {
      if (requestGenRef.current === gen) inFlightRef.current = false;
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.nativeEvent.isComposing || compositionRef.current?.guards(event.nativeEvent)) return;
    if (event.repeat) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (flow.phase === "preview" || flow.phase === "previewing" || flow.phase === "sending") {
        return;
      }
      quoteToChat();
    }
  };

  const handleActionKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.repeat && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const showDraft =
    !feedback.unsupported &&
    identity !== undefined &&
    flow.phase !== "preview" &&
    flow.phase !== "previewing" &&
    flow.phase !== "sending" &&
    flow.phase !== "blocked" &&
    flow.phase !== "sent";
  const rangeTooLong = !isRoomFeedbackRangeEligible(selection.lineStart, selection.lineEnd);
  const draftEnabled = canDraftRoomFeedback({
    identity,
    lineStart: selection.lineStart,
    lineEnd: selection.lineEnd,
    note: trimmedNote,
    phase: flow.phase === "preview" ? "idle" : flow.phase,
    unsupported: feedback.unsupported,
  });
  const preview = flow.phase === "preview" ? flow.preview : undefined;
  const busy = flow.phase === "previewing" || flow.phase === "sending";
  const noteLocked = busy || flow.phase === "sent";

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
        disabled={noteLocked || roomFeedbackRequiresReselection(flow)}
        onChange={(event) => {
          const nextNote = event.target.value;
          setNote(nextNote);
          if (flow.phase !== "idle" && flow.phase !== "previewing") {
            requestGenRef.current += 1;
            inFlightRef.current = false;
            setFlow(clearRoomFeedbackFlow());
          }
        }}
        onKeyDown={handleKeyDown}
      />
      {rangeTooLong && identity !== undefined ? (
        <div className={css.commentStatus} role="status">
          {labels.feedbackRangeTooLong}
        </div>
      ) : null}
      {flow.phase === "previewing" ? (
        <div className={css.commentStatus} role="status">
          {labels.feedbackPreviewing}
        </div>
      ) : null}
      {preview ? (
        <dl className={css.commentPreview} aria-live="polite">
          {preview.roomTitle ? (
            <>
              <dt>{labels.feedbackRoom}</dt>
              <dd title={preview.roomTitle}>{preview.roomTitle}</dd>
            </>
          ) : null}
          <dt>{labels.feedbackOwner}</dt>
          <dd title={preview.owner}>{preview.owner}</dd>
          <dt>{labels.feedbackThread}</dt>
          <dd title={preview.threadId}>{preview.threadId}</dd>
          <dt>{labels.feedbackTask}</dt>
          <dd title={preview.deliverable}>{preview.deliverable}</dd>
          <dt>{labels.feedbackRange}</dt>
          <dd>
            {preview.path} {preview.rangeLabel}
            {preview.branch ? ` · ${preview.branch}` : ""}
          </dd>
          <dt>{labels.feedbackMessage}</dt>
          <dd className={css.commentPreviewMessage}>{preview.message}</dd>
        </dl>
      ) : null}
      {flow.block ? (
        <div className={css.commentStatus} role="alert">
          {blockMessage(flow.block, labels)}
          {roomFeedbackRequiresReselection(flow) ? ` ${labels.feedbackReselect}` : ""}
        </div>
      ) : null}
      <div className={css.commentActions} onKeyDown={handleActionKeyDown}>
        <Button size="sm" variant="ghost" onClick={onCancel} disabled={flow.phase === "sending"}>
          {labels.cancel}
        </Button>
        <Button
          size="sm"
          variant={preview ? "ghost" : "primary"}
          disabled={trimmedNote.length === 0 || busy}
          onClick={quoteToChat}
        >
          {labels.sendToChat}
        </Button>
        {showDraft ? (
          <Button
            size="sm"
            variant="outline"
            disabled={!draftEnabled || busy}
            onClick={draftForOwner}
          >
            {labels.draftForOwner}
          </Button>
        ) : null}
        {preview ? (
          <Button
            size="sm"
            variant="primary"
            disabled={!canConfirmRoomFeedbackSend(flow)}
            onClick={confirmSend}
          >
            {labels.feedbackSend}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
