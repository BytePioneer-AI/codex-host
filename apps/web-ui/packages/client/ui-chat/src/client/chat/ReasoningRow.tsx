/** Assistant reasoning disclosure, independent of Tool-call presentation. */
import { memo, useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import {
  DisclosureRow,
  IconThinkOutlineRegular,
  MarkdownText,
  StateDot,
  TextShimmer,
  useRowRunningFocus,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps, UseDisclosure, UsePresentation } from "../contract/slots.ts";
import { markdownLabels } from "../markdown-labels.ts";
import { useChatVirtualState } from "./virtual-state-context.tsx";
import a11yCss from "./accessibility.module.css";
import css from "./ReasoningRow.module.css";

const NOOP_SUBSCRIBE = (): (() => void) => () => {};

const THINK_ICON = <IconThinkOutlineRegular size={14} />;

function firstLine(text: string): string {
  const newline = text.indexOf("\n");
  return newline === -1 ? text : text.slice(0, newline);
}

const SAMPLE_BOUNDARY_CHARS = 32;

function isSeparatorBlankLine(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) {
    const code = text.charCodeAt(i);
    if (code !== 32 && code !== 9) return false;
  }
  return true;
}

/**
 * Incremental O(1)-per-chunk scanner for the latest completed paragraph's first line.
 * Equivalent to scanning `/\r?\n(?:[\t ]*\r?\n)+/g` from offset 0, while resuming from
 * the last processed newline whenever streaming appends new characters.
 */
export class ReasoningSummaryTracker {
  private lastText = "";
  private lastLength = 0;
  private headSample = "";
  private tailSample = "";
  private midChar = -1;
  private lineStart = 0;
  private scannedOffset = 0;
  private currentLineNonBlank = false;
  private summary = "";
  private atParagraphStart = true;
  private seenAnyNewline = false;
  private totalScannedChars = 0;

  /** Total characters scanned across all `update()` calls (for O(N) regression tests). */
  get scannedChars(): number {
    return this.totalScannedChars;
  }

  /** Advance the incremental summary for `text` and return the latest completed paragraph head. */
  update(text: string): string {
    if (text === this.lastText) return this.summary;
    if (!this.isIncrementalAppend(text)) {
      this.lineStart = 0;
      this.scannedOffset = 0;
      this.currentLineNonBlank = false;
      this.summary = "";
      this.atParagraphStart = true;
      this.seenAnyNewline = false;
    }
    const len = text.length;
    // Back up by 1 char only if the previous chunk ended right on a '\r' so a split "\r" + "\n"
    // is still recognized as CRLF without marking the line non-blank.
    let searchFrom =
      this.scannedOffset > this.lineStart && text.charCodeAt(this.scannedOffset - 1) === 13
        ? this.scannedOffset - 1
        : this.scannedOffset;
    const scanStart = searchFrom;
    while (searchFrom < len) {
      const nl = text.indexOf("\n", searchFrom);
      if (nl === -1) {
        // Check only the newly arrived suffix for non-blank characters (excluding a trailing '\r'
        // that may pair with a '\n' in the next chunk).
        const checkEnd = len > this.lineStart && text.charCodeAt(len - 1) === 13 ? len - 1 : len;
        if (!this.currentLineNonBlank && checkEnd > searchFrom) {
          this.currentLineNonBlank = !isSeparatorBlankLine(text, searchFrom, checkEnd);
        }
        searchFrom = len;
        break;
      }
      const lineEnd = nl > this.lineStart && text.charCodeAt(nl - 1) === 13 ? nl - 1 : nl;
      if (!this.currentLineNonBlank && lineEnd > searchFrom) {
        this.currentLineNonBlank = !isSeparatorBlankLine(text, searchFrom, lineEnd);
      }
      if (this.seenAnyNewline && !this.currentLineNonBlank) {
        this.atParagraphStart = true;
      } else {
        if (this.atParagraphStart) {
          const candidate = text.slice(this.lineStart, lineEnd).trim();
          if (candidate !== "") this.summary = candidate;
          this.atParagraphStart = false;
        }
        this.seenAnyNewline = true;
      }
      this.lineStart = nl + 1;
      searchFrom = nl + 1;
      this.currentLineNonBlank = false;
    }
    this.totalScannedChars += Math.max(0, len - scanStart);
    this.scannedOffset = len;
    this.lastText = text;
    this.lastLength = len;
    this.headSample = text.slice(0, SAMPLE_BOUNDARY_CHARS);
    this.tailSample =
      len <= SAMPLE_BOUNDARY_CHARS ? text : text.slice(len - SAMPLE_BOUNDARY_CHARS, len);
    this.midChar = len === 0 ? -1 : text.charCodeAt(len >>> 1);
    return this.summary;
  }

  private isIncrementalAppend(text: string): boolean {
    const prevLen = this.lastLength;
    if (prevLen === 0 || text.length < prevLen) return false;
    const headLen = this.headSample.length;
    for (let i = 0; i < headLen; i += 1) {
      if (text.charCodeAt(i) !== this.headSample.charCodeAt(i)) return false;
    }
    const tailLen = this.tailSample.length;
    const tailOffset = prevLen - tailLen;
    for (let i = 0; i < tailLen; i += 1) {
      if (text.charCodeAt(tailOffset + i) !== this.tailSample.charCodeAt(i)) return false;
    }
    return text.charCodeAt(prevLen >>> 1) === this.midChar;
  }
}

export function latestCompletedParagraphFirstLine(text: string): string {
  const tracker = new ReasoningSummaryTracker();
  return tracker.update(text);
}

/**
 * Render one assistant reasoning block collapsed until the reader opens it. The
 * collapsed summary omits double-asterisk markers; expanded content renders
 * the complete Markdown with secondary typography. A streaming preview advances
 * when a paragraph's first line completes. Mode changes toggle CSS display without unmounting
 * collapsed summaries.
 * @param props.text - complete or streaming reasoning text.
 * @param props.running - whether this block is the streaming tail.
 * @param props.usePresentation - live display-policy selector for this reasoning row.
 * @param props.useDisclosure - independent open state with enclosing-Turn resets.
 * @param props.t - conversation locale seat for status and Markdown actions.
 * @returns the reasoning disclosure.
 */
export const ReasoningRow = memo(function ReasoningRow({
  nodeKey,
  blockIndex,
  text,
  running,
  usePresentation,
  useDisclosure,
  t,
}: {
  nodeKey?: string | undefined;
  blockIndex?: number | undefined;
  text: string;
  running: boolean;
  useDisclosure: UseDisclosure;
  usePresentation: UsePresentation;
  t: ChatViewSlotProps["t"];
}) {
  const virtualState = useChatVirtualState();
  const { expanded, toggle } = useDisclosure();
  const searchForcedOpen = useSyncExternalStore(
    useCallback(
      (listener) =>
        virtualState === null || nodeKey === undefined || blockIndex === undefined
          ? NOOP_SUBSCRIBE()
          : virtualState.subscribeNodeSearchReveal(nodeKey, listener),
      [virtualState, nodeKey, blockIndex],
    ),
    useCallback(
      () =>
        virtualState !== null &&
        nodeKey !== undefined &&
        blockIndex !== undefined &&
        virtualState.isReasoningSearchRevealed(nodeKey, blockIndex),
      [virtualState, nodeKey, blockIndex],
    ),
    () => false,
  );
  const effectiveExpanded = expanded || searchForcedOpen;
  const handleToggle = useCallback(() => {
    if (
      searchForcedOpen &&
      virtualState !== null &&
      nodeKey !== undefined &&
      blockIndex !== undefined
    ) {
      virtualState.clearSearchRevealReasoning(nodeKey, blockIndex);
      if (!expanded) return;
    }
    toggle();
  }, [blockIndex, expanded, nodeKey, searchForcedOpen, toggle, virtualState]);
  const focus = useRowRunningFocus();
  const shimmer = running && (focus === null ? true : focus.shimmer);
  const trailingMeta = shimmer ? focus?.trailingMeta : undefined;
  const icon = running && !shimmer ? <StateDot state="ongoing" size={12} /> : THINK_ICON;
  const labels = useMemo(() => markdownLabels(t), [t]);
  const summaryTrackerRef = useRef<ReasoningSummaryTracker | null>(null);
  const summaryText = running
    ? (summaryTrackerRef.current ??= new ReasoningSummaryTracker()).update(text)
    : firstLine(text);
  const summary = useMemo(() => summaryText.replaceAll("**", ""), [summaryText]);
  const preview = usePresentation(
    (policy) => !effectiveExpanded && summary !== "" && (running || policy.settledReasoningPreview),
  );
  const collapsedContent = useMemo(
    () => (
      <>
        <span className={css.separator} data-shimmer-decoration aria-hidden />
        <span className={css.summary} data-streaming={running || undefined}>
          <span className={css.summaryText}>
            <TextShimmer>{summary}</TextShimmer>
          </span>
        </span>
      </>
    ),
    [running, summary],
  );
  const content = useMemo(
    () =>
      effectiveExpanded ? (
        <div className={css.thinkBody} data-chat-reasoning-body="">
          <MarkdownText text={text} streaming={running} labels={labels} variant="compact" />
        </div>
      ) : undefined,
    [effectiveExpanded, labels, running, text],
  );

  return (
    <div
      className={css.root}
      data-variant="think"
      data-state={running ? "running" : "ok"}
      data-expanded={effectiveExpanded || undefined}
      data-preview={preview || undefined}
    >
      {running && <span className={a11yCss.visuallyHidden}>{t("row.running")}</span>}
      <DisclosureRow
        rowClassName={css.row}
        leadingClassName={css.leading}
        titleClassName={css.title}
        icon={icon}
        title={t("message.think")}
        running={running}
        shimmer={shimmer}
        trailingMeta={trailingMeta}
        open={effectiveExpanded}
        expandable
        expandOnRowClick
        onToggle={handleToggle}
        collapsedContent={collapsedContent}
      >
        {content}
      </DisclosureRow>
    </div>
  );
});
