/** Monospace inline text editor with synced line numbers, Tab indentation, IME-safe Cmd+S, and status bar. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, RefObject } from "react";
import clsx from "clsx";
import { observeComposition } from "@deepseek-ai/dsh-client-ui-primitives";
import type { EditSaveStatus } from "./edit-state.ts";
import type { TextMatchOffset } from "./document-find.ts";
import type { SidebarDocumentPreviewKey } from "./locales.ts";
import css from "./InlineTextEditor.module.css";

type Translate = (key: SidebarDocumentPreviewKey, params?: Record<string, unknown>) => string;

export interface InlineTextEditorProps {
  readonly value: string;
  readonly onChange: (next: string) => void;
  readonly onSave: () => void;
  readonly disabled?: boolean;
  readonly wrap?: boolean;
  readonly dirty: boolean;
  readonly saveStatus: EditSaveStatus;
  readonly saveError?: string | undefined;
  readonly initialScrollRatio?: number | undefined;
  readonly textareaRef?: RefObject<HTMLTextAreaElement | null>;
  readonly findMatches?: readonly TextMatchOffset[] | undefined;
  readonly activeFindIndex?: number | undefined;
  readonly t: Translate;
}

interface CursorPosition {
  readonly line: number;
  readonly column: number;
}

function cursorPositionOf(text: string, selectionStart: number): CursorPosition {
  const clamped = Math.max(0, Math.min(selectionStart, text.length));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: clamped - lastNewline };
}

function lineCountOf(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

/** Apply 2-space Tab or Shift+Tab indentation and return updated value + selection range. */
export function applyTabIndentation(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  unindent: boolean,
): { readonly value: string; readonly selectionStart: number; readonly selectionEnd: number } {
  const indent = "  ";
  if (!unindent && selectionStart === selectionEnd) {
    const next = `${text.slice(0, selectionStart)}${indent}${text.slice(selectionEnd)}`;
    return {
      value: next,
      selectionStart: selectionStart + indent.length,
      selectionEnd: selectionStart + indent.length,
    };
  }

  const lineStart = text.lastIndexOf("\n", Math.max(0, selectionStart - 1)) + 1;
  const lineEndIndex = text.indexOf("\n", selectionEnd);
  const blockEnd = lineEndIndex === -1 ? text.length : lineEndIndex;
  const block = text.slice(lineStart, blockEnd);
  const lines = block.split("\n");

  let firstDelta = 0;
  let totalDelta = 0;
  const updated = lines.map((line, index) => {
    if (unindent) {
      let removed = 0;
      if (line.startsWith("  ")) removed = 2;
      else if (line.startsWith(" ") || line.startsWith("\t")) removed = 1;
      if (index === 0) firstDelta = -removed;
      totalDelta -= removed;
      return line.slice(removed);
    }
    if (index === 0) firstDelta = indent.length;
    totalDelta += indent.length;
    return `${indent}${line}`;
  });

  const next = `${text.slice(0, lineStart)}${updated.join("\n")}${text.slice(blockEnd)}`;
  const nextStart = Math.max(lineStart, selectionStart + firstDelta);
  const nextEnd = Math.max(nextStart, selectionEnd + totalDelta);
  return { value: next, selectionStart: nextStart, selectionEnd: nextEnd };
}

export function InlineTextEditor({
  value,
  onChange,
  onSave,
  disabled = false,
  wrap = false,
  dirty,
  saveStatus,
  saveError,
  initialScrollRatio,
  textareaRef: externalRef,
  findMatches,
  activeFindIndex = 0,
  t,
}: InlineTextEditorProps): ReactNode {
  const internalRef = useRef<HTMLTextAreaElement | null>(null);
  const textareaRef = externalRef ?? internalRef;
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const pendingSelectionRef = useRef<{ start: number; end: number } | null>(null);
  const appliedInitialScrollRef = useRef(false);
  const [cursor, setCursor] = useState<CursorPosition>({ line: 1, column: 1 });

  useEffect(() => {
    const observer = observeComposition(document);
    compositionRef.current = observer;
    return () => {
      observer.dispose();
      compositionRef.current = null;
    };
  }, []);

  const lineCount = useMemo(() => lineCountOf(value), [value]);
  const lineNumbers = useMemo(() => {
    const nums = new Array<number>(lineCount);
    for (let i = 0; i < lineCount; i += 1) nums[i] = i + 1;
    return nums;
  }, [lineCount]);

  // Restore scroll ratio smoothly when switching from Preview to Edit.
  useEffect(() => {
    if (appliedInitialScrollRef.current) return;
    appliedInitialScrollRef.current = true;
    const ratio = initialScrollRatio;
    if (ratio === undefined || ratio <= 0) return;
    const frame = requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      if (textarea === null) return;
      const maxScroll = Math.max(0, textarea.scrollHeight - textarea.clientHeight);
      const target = Math.round(maxScroll * Math.min(1, ratio));
      textarea.scrollTop = target;
      if (gutterRef.current !== null) gutterRef.current.scrollTop = target;
    });
    return () => cancelAnimationFrame(frame);
  }, [initialScrollRatio, textareaRef]);

  // Restore selection after programmatic Tab / Shift+Tab indentation.
  useEffect(() => {
    const pending = pendingSelectionRef.current;
    const textarea = textareaRef.current;
    if (pending === null || textarea === null) return;
    pendingSelectionRef.current = null;
    textarea.setSelectionRange(pending.start, pending.end);
    setCursor(cursorPositionOf(value, pending.start));
  }, [value, textareaRef]);

  const syncCursor = useCallback(() => {
    const textarea = textareaRef.current;
    if (textarea === null) return;
    setCursor(cursorPositionOf(textarea.value, textarea.selectionStart));
  }, [textareaRef]);

  const handleScroll = useCallback(() => {
    const textarea = textareaRef.current;
    if (textarea === null) return;
    if (gutterRef.current !== null) gutterRef.current.scrollTop = textarea.scrollTop;
    if (backdropRef.current !== null) {
      backdropRef.current.scrollTop = textarea.scrollTop;
      backdropRef.current.scrollLeft = textarea.scrollLeft;
    }
  }, [textareaRef]);

  const hasFindMatches = findMatches !== undefined && findMatches.length > 0;
  const highlightedNodes = useMemo((): ReactNode => {
    if (!hasFindMatches) return null;
    const parts: ReactNode[] = [];
    let cursor = 0;
    for (let i = 0; i < findMatches.length; i += 1) {
      const match = findMatches[i]!;
      const start = Math.max(cursor, Math.min(match.start, value.length));
      const end = Math.max(start, Math.min(match.end, value.length));
      if (start > cursor) parts.push(value.slice(cursor, start));
      if (end > start) {
        parts.push(
          <mark
            key={`${start}-${end}`}
            className={i === activeFindIndex ? css.findMarkActive : css.findMark}
            data-editor-find-match={i === activeFindIndex ? "active" : "match"}
          >
            {value.slice(start, end)}
          </mark>,
        );
      }
      cursor = end;
    }
    if (cursor < value.length) parts.push(value.slice(cursor));
    if (value.endsWith("\n")) parts.push(" ");
    return parts;
  }, [activeFindIndex, findMatches, hasFindMatches, value]);

  useEffect(() => {
    if (!hasFindMatches) return;
    handleScroll();
  }, [activeFindIndex, handleScroll, hasFindMatches, value]);

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>) => {
      const composing =
        compositionRef.current?.guards(event.nativeEvent) === true ||
        event.nativeEvent.isComposing ||
        event.keyCode === 229;
      if (composing) return;

      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        event.stopPropagation();
        if (!disabled) onSave();
        return;
      }

      if (event.key === "Tab" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        const textarea = event.currentTarget;
        const result = applyTabIndentation(
          textarea.value,
          textarea.selectionStart,
          textarea.selectionEnd,
          event.shiftKey,
        );
        if (result.value !== textarea.value) {
          pendingSelectionRef.current = {
            start: result.selectionStart,
            end: result.selectionEnd,
          };
          onChange(result.value);
        } else {
          pendingSelectionRef.current = null;
          if (
            textarea.selectionStart !== result.selectionStart ||
            textarea.selectionEnd !== result.selectionEnd
          ) {
            textarea.setSelectionRange(result.selectionStart, result.selectionEnd);
          }
          setCursor(cursorPositionOf(textarea.value, result.selectionStart));
        }
      }
    },
    [disabled, onChange, onSave],
  );

  const statusText =
    saveStatus === "saving"
      ? t("edit.saving")
      : saveStatus === "saved"
        ? t("edit.saved")
        : saveStatus === "error"
          ? (saveError ?? t("saveError.generic"))
          : dirty
            ? t("edit.unsaved")
            : "";

  return (
    <div className={css.editor} data-inline-text-editor>
      <div className={css.surface}>
        <div ref={gutterRef} className={css.gutter} aria-hidden="true" data-editor-gutter>
          {lineNumbers.map((line) => (
            <div
              key={line}
              className={clsx(css.lineNum, line === cursor.line && css.lineNumActive)}
            >
              {line}
            </div>
          ))}
        </div>
        <div className={css.textareaHost}>
          {hasFindMatches && (
            <div
              ref={backdropRef}
              className={clsx(css.highlightBackdrop, wrap && css.textareaWrap)}
              aria-hidden="true"
              data-editor-find-backdrop
            >
              {highlightedNodes}
            </div>
          )}
          <textarea
            ref={textareaRef}
            className={clsx(css.textarea, wrap && css.textareaWrap)}
            value={value}
            disabled={disabled}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            aria-label={t("editor.ariaLabel")}
            data-inline-editor-textarea
            onChange={(event) => {
              pendingSelectionRef.current = null;
              onChange(event.target.value);
              setCursor(cursorPositionOf(event.target.value, event.target.selectionStart));
            }}
            onScroll={handleScroll}
            onKeyDown={handleKeyDown}
            onKeyUp={syncCursor}
            onClick={syncCursor}
            onSelect={syncCursor}
          />
        </div>
      </div>
      <div className={css.statusBar} data-inline-editor-status>
        <div className={css.statusGroup}>
          <span className={css.statusItem}>
            {t("editor.cursor", { line: cursor.line, column: cursor.column })}
          </span>
          <span className={css.statusDot} aria-hidden="true">
            ·
          </span>
          <span className={css.statusItem}>{t("editor.chars", { count: value.length })}</span>
          <span className={css.statusDot} aria-hidden="true">
            ·
          </span>
          <span className={css.statusItem}>{t("editor.encoding")}</span>
        </div>
        {statusText !== "" && (
          <span
            className={clsx(
              css.statusState,
              saveStatus === "saved" && css.statusSaved,
              saveStatus === "error" && css.statusError,
              saveStatus === "idle" && dirty && css.statusDirty,
            )}
            role={saveStatus === "error" ? "alert" : "status"}
          >
            {statusText}
          </span>
        )}
      </div>
    </div>
  );
}
