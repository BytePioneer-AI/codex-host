/** Floating selection bar ("Quote & Ask Agent" / "Add review comment") for TextPreview. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { usePortalContainer } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  PREVIEW_QUOTE_ASK_EVENT,
  formatLineRangeLabel,
  formatQuoteAskPrompt,
  resolveSelectionLineRange,
  type PreviewQuoteAskDetail,
  type PreviewReviewCommentInput,
} from "./review-dock-store.ts";
import css from "./PreviewReviewDock.module.css";

interface ActivePreviewSelection {
  readonly text: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly anchorRect: {
    readonly left: number;
    readonly top: number;
    readonly bottom: number;
    readonly width: number;
  };
}

const VIEWPORT_MARGIN = 10;
const BAR_GAP = 8;

export function PreviewSelectionToolbar({
  containerRef,
  filePath,
  fullText,
  enabled,
  onFallbackQuoteAsk,
  onAddReviewComment,
  t,
}: {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly filePath: string;
  readonly fullText?: string | undefined;
  readonly enabled: boolean;
  readonly onFallbackQuoteAsk: (prompt: string) => void;
  readonly onAddReviewComment: (input: PreviewReviewCommentInput) => void;
  readonly t: TranslateNS<"sidebarDocumentPreview">;
}): ReactNode {
  const portalContainer = usePortalContainer();
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);

  const [selection, setSelection] = useState<ActivePreviewSelection | null>(null);
  const [commentOpen, setCommentOpen] = useState(false);
  const [commentDraft, setCommentDraft] = useState("");
  const [pos, setPos] = useState<{ readonly left: number; readonly top: number } | null>(null);

  const commentOpenRef = useRef(false);
  commentOpenRef.current = commentOpen;
  const fullTextRef = useRef(fullText);
  fullTextRef.current = fullText;

  const dismiss = useCallback(() => {
    setSelection(null);
    setCommentOpen(false);
    setCommentDraft("");
  }, []);

  useEffect(() => {
    if (!enabled) dismiss();
  }, [enabled, filePath, dismiss]);

  useEffect(() => {
    if (!enabled) return;
    const container = containerRef.current;
    if (container === null) return;

    const captureSelection = (): void => {
      if (commentOpenRef.current) return;
      const sel = window.getSelection();
      if (sel === null || sel.isCollapsed || sel.rangeCount === 0) {
        setSelection(null);
        return;
      }
      const range = sel.getRangeAt(0);
      if (!container.contains(range.startContainer) || !container.contains(range.endContainer)) {
        setSelection(null);
        return;
      }
      const rawText = sel.toString();
      if (rawText.trim() === "") {
        setSelection(null);
        return;
      }
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setSelection(null);
        return;
      }
      const { startLine, endLine } = resolveSelectionLineRange(
        container,
        range,
        fullTextRef.current,
      );
      setSelection({
        text: rawText,
        startLine,
        endLine,
        anchorRect: {
          left: rect.left,
          top: rect.top,
          bottom: rect.bottom,
          width: rect.width,
        },
      });
    };

    const onMouseUp = (): void => {
      window.requestAnimationFrame(captureSelection);
    };
    const onKeyUp = (event: KeyboardEvent): void => {
      if (event.shiftKey || event.key === "a" || event.key === "A") {
        captureSelection();
      }
    };
    const onSelectionChange = (): void => {
      if (commentOpenRef.current) return;
      const sel = window.getSelection();
      if (sel === null || sel.isCollapsed) {
        setSelection(null);
      }
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target instanceof Node ? event.target : null;
      if (target !== null && popoverRef.current?.contains(target)) return;
      if (commentOpenRef.current) {
        dismiss();
      }
    };

    container.addEventListener("mouseup", onMouseUp);
    container.addEventListener("keyup", onKeyUp);
    document.addEventListener("selectionchange", onSelectionChange);
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      container.removeEventListener("mouseup", onMouseUp);
      container.removeEventListener("keyup", onKeyUp);
      document.removeEventListener("selectionchange", onSelectionChange);
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [containerRef, enabled, dismiss]);

  useEffect(() => {
    if (selection === null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        dismiss();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [selection, dismiss]);

  useEffect(() => {
    if (commentOpen) {
      textareaRef.current?.focus();
    }
  }, [commentOpen]);

  useLayoutEffect(() => {
    if (selection === null) {
      setPos(null);
      return;
    }
    const popover = popoverRef.current;
    const width = popover?.offsetWidth ?? (commentOpen ? 300 : 220);
    const height = popover?.offsetHeight ?? (commentOpen ? 160 : 36);
    const centeredLeft = selection.anchorRect.left + selection.anchorRect.width / 2 - width / 2;
    const left = Math.max(
      VIEWPORT_MARGIN,
      Math.min(centeredLeft, window.innerWidth - width - VIEWPORT_MARGIN),
    );
    const aboveTop = selection.anchorRect.top - height - BAR_GAP;
    const belowTop = selection.anchorRect.bottom + BAR_GAP;
    const top =
      aboveTop >= VIEWPORT_MARGIN
        ? aboveTop
        : Math.min(
            belowTop,
            Math.max(VIEWPORT_MARGIN, window.innerHeight - height - VIEWPORT_MARGIN),
          );
    setPos({ left, top });
  }, [selection, commentOpen]);

  if (!enabled || selection === null) return null;

  const rangeLabel = formatLineRangeLabel(selection.startLine, selection.endLine);

  const handleQuoteAsk = (): void => {
    const detail: PreviewQuoteAskDetail = {
      text: selection.text,
      filePath,
      startLine: selection.startLine,
      endLine: selection.endLine,
      action: "ask",
    };
    const event = new CustomEvent<PreviewQuoteAskDetail>(PREVIEW_QUOTE_ASK_EVENT, {
      cancelable: true,
      detail,
    });
    const notPrevented = window.dispatchEvent(event);
    if (notPrevented) {
      onFallbackQuoteAsk(formatQuoteAskPrompt(detail));
    }
    window.getSelection()?.removeAllRanges();
    dismiss();
  };

  const handleSaveComment = (): void => {
    const trimmed = commentDraft.trim();
    if (trimmed === "") return;
    onAddReviewComment({
      filePath,
      startLine: selection.startLine,
      endLine: selection.endLine,
      code: selection.text,
      comment: trimmed,
    });
    window.getSelection()?.removeAllRanges();
    dismiss();
  };

  const excerptLine = selection.text.replace(/\s+/gu, " ").trim();
  const displayFileName =
    filePath.replaceAll("\\", "/").replace(/\/+$/u, "").split("/").at(-1) || filePath;

  const overlay = (
    <div
      ref={popoverRef}
      className={commentOpen ? css.commentPopover : css.selectionBar}
      data-preview-selection-toolbar=""
      style={
        pos === null
          ? ({ visibility: "hidden", left: 0, top: 0 } as CSSProperties)
          : ({ left: pos.left, top: pos.top } as CSSProperties)
      }
      onMouseDown={(event) => {
        if (!commentOpen) {
          // Keep current text selection alive while pressing toolbar buttons.
          event.preventDefault();
        }
      }}
    >
      {!commentOpen ? (
        <>
          <span className={css.selectionRangeBadge}>{rangeLabel}</span>
          <button
            type="button"
            className={css.selectionAction}
            data-preview-action="quote-ask"
            onClick={handleQuoteAsk}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M2.5 3.5C2.5 2.94772 2.94772 2.5 3.5 2.5H12.5C13.0523 2.5 13.5 2.94772 13.5 3.5V10C13.5 10.5523 13.0523 11 12.5 11H6.2L3.3 13.4C2.96 13.68 2.5 13.44 2.5 13V3.5Z"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
            </svg>
            <span>{t("review.quoteAsk")}</span>
          </button>
          <span className={css.selectionDivider} aria-hidden="true" />
          <button
            type="button"
            className={css.selectionAction}
            data-preview-action="add-comment"
            onClick={() => {
              setCommentOpen(true);
            }}
          >
            <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
              <path
                d="M8 3.25V12.75M3.25 8H12.75"
                stroke="currentColor"
                strokeWidth="1.4"
                strokeLinecap="round"
              />
            </svg>
            <span>{t("review.addComment")}</span>
          </button>
        </>
      ) : (
        <div className={css.commentForm} data-preview-comment-form="">
          <div className={css.commentFormHeader}>
            <span className={css.commentFormPath} title={filePath}>
              {displayFileName}
            </span>
            <span className={css.selectionRangeBadge}>{rangeLabel}</span>
          </div>
          {excerptLine !== "" && <code className={css.commentExcerpt}>{excerptLine}</code>}
          <textarea
            ref={textareaRef}
            className={css.commentTextarea}
            rows={3}
            placeholder={t("review.commentPlaceholder")}
            value={commentDraft}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onChange={(event) => {
              setCommentDraft(event.currentTarget.value);
            }}
            onKeyDown={(event) => {
              if (composingRef.current || event.nativeEvent.isComposing || event.keyCode === 229) {
                return;
              }
              if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                event.preventDefault();
                handleSaveComment();
              }
            }}
          />
          <div className={css.commentFormFooter}>
            <button type="button" className={css.ghostButton} onClick={dismiss}>
              {t("review.cancel")}
            </button>
            <button
              type="button"
              className={css.primaryButton}
              disabled={commentDraft.trim() === ""}
              onClick={handleSaveComment}
            >
              {t("review.saveComment")}
            </button>
          </div>
        </div>
      )}
    </div>
  );

  return createPortal(overlay, portalContainer);
}
