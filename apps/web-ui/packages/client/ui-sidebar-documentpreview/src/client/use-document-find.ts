/**
 * Stateful controller for in-document find across preview, diff, and inline edit modes.
 *
 * Scopes `Cmd/Ctrl+F` to the focused document pane, keeps DOM `Range` highlights synced
 * across async syntax highlighting (via a scoped `MutationObserver` only while searching),
 * and scrolls the active match into view without mutating React-managed DOM nodes.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import {
  clearDocumentFindHighlights,
  collectDomTextMatches,
  findTextOffsets,
  scrollRangeIntoView,
  scrollTextareaMatchIntoView,
  selectedFindSeed,
  syncDocumentFindHighlights,
  type TextMatchOffset,
} from "./document-find.ts";

export interface UseDocumentFindOptions {
  readonly enabled: boolean;
  readonly isEditing: boolean;
  readonly editText: string;
  readonly contentSignature: string;
  readonly docKey: string;
  readonly previewRef: RefObject<HTMLDivElement | null>;
  readonly searchRootRef: RefObject<HTMLElement | null>;
  readonly scrollportRef: RefObject<HTMLElement | null>;
  readonly editorTextareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly onBeforeScroll?: () => void;
  readonly onAfterScroll?: (scrollport: HTMLElement) => void;
}

export interface DocumentFindController {
  readonly open: boolean;
  readonly query: string;
  readonly matchCase: boolean;
  readonly matchCount: number;
  readonly activeIndex: number;
  readonly truncated: boolean;
  readonly editMatches: readonly TextMatchOffset[];
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly openFind: () => void;
  readonly toggleFind: () => void;
  readonly closeFind: () => void;
  readonly setQuery: (value: string) => void;
  readonly toggleMatchCase: () => void;
  readonly nextMatch: () => void;
  readonly prevMatch: () => void;
}

export function useDocumentFind({
  enabled,
  isEditing,
  editText,
  contentSignature,
  docKey,
  previewRef,
  searchRootRef,
  scrollportRef,
  editorTextareaRef,
  onBeforeScroll,
  onAfterScroll,
}: UseDocumentFindOptions): DocumentFindController {
  const onBeforeScrollRef = useRef(onBeforeScroll);
  onBeforeScrollRef.current = onBeforeScroll;
  const onAfterScrollRef = useRef(onAfterScroll);
  onAfterScrollRef.current = onAfterScroll;
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [matchCount, setMatchCount] = useState(0);
  const [activeIndex, setActiveIndex] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [editMatches, setEditMatches] = useState<readonly TextMatchOffset[]>([]);
  const [domRevision, setDomRevision] = useState(0);
  const [navTick, setNavTick] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const ownerRef = useRef<object>({});
  const rangesRef = useRef<readonly Range[]>([]);
  const offsetsRef = useRef<readonly TextMatchOffset[]>([]);
  const shouldScrollRef = useRef(false);

  const focusInput = useCallback(() => {
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (input === null) return;
      input.focus({ preventScroll: true });
      input.select();
    });
  }, []);

  const openFind = useCallback(() => {
    if (!enabled) return;
    const seed = selectedFindSeed(previewRef.current);
    if (seed !== undefined) {
      setQueryState(seed);
      setActiveIndex(0);
      shouldScrollRef.current = true;
    }
    setOpen(true);
    focusInput();
  }, [enabled, focusInput, previewRef]);

  const closeFind = useCallback(() => {
    setOpen(false);
    setEditMatches([]);
    clearDocumentFindHighlights(ownerRef.current);
    rangesRef.current = [];
    offsetsRef.current = [];
  }, []);

  const toggleFind = useCallback(() => {
    if (open) closeFind();
    else openFind();
  }, [closeFind, open, openFind]);

  const setQuery = useCallback((value: string) => {
    setQueryState(value);
    setActiveIndex(0);
    shouldScrollRef.current = true;
  }, []);

  const toggleMatchCase = useCallback(() => {
    setMatchCase((prev) => !prev);
    setActiveIndex(0);
    shouldScrollRef.current = true;
  }, []);

  const stepMatch = useCallback((delta: number) => {
    setMatchCount((count) => {
      if (count <= 0) return count;
      shouldScrollRef.current = true;
      setActiveIndex((current) => (current + delta + count) % count);
      setNavTick((tick) => tick + 1);
      return count;
    });
  }, []);

  const nextMatch = useCallback(() => stepMatch(1), [stepMatch]);
  const prevMatch = useCallback(() => stepMatch(-1), [stepMatch]);

  // Reset open/matches when switching to another document or when search becomes unavailable.
  useEffect(() => {
    setOpen(false);
    setEditMatches([]);
    setMatchCount(0);
    setActiveIndex(0);
    setTruncated(false);
    rangesRef.current = [];
    offsetsRef.current = [];
    clearDocumentFindHighlights(ownerRef.current);
  }, [docKey]);

  useEffect(() => {
    if (!enabled && open) {
      closeFind();
    }
  }, [closeFind, enabled, open]);

  // Clear CSS highlights on unmount.
  useEffect(() => {
    const owner = ownerRef.current;
    return () => {
      clearDocumentFindHighlights(owner);
    };
  }, []);

  // Re-collect DOM matches when async syntax highlighting / lazy markdown chunks mutate the preview DOM.
  useEffect(() => {
    if (!enabled || !open || isEditing || query.length === 0) return undefined;
    const root = searchRootRef.current;
    if (root === null || typeof MutationObserver === "undefined") return undefined;
    let raf: number | null = null;
    const observer = new MutationObserver(() => {
      if (raf !== null) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        setDomRevision((rev) => rev + 1);
      });
    });
    observer.observe(root, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (raf !== null) cancelAnimationFrame(raf);
    };
  }, [enabled, isEditing, open, query, searchRootRef]);

  // Compute matches (DOM ranges in preview/diff, text offsets in edit mode).
  useEffect(() => {
    if (!enabled || !open || query.length === 0) {
      rangesRef.current = [];
      offsetsRef.current = [];
      setEditMatches([]);
      setMatchCount(0);
      setActiveIndex(0);
      setTruncated(false);
      clearDocumentFindHighlights(ownerRef.current);
      return;
    }

    if (isEditing) {
      clearDocumentFindHighlights(ownerRef.current);
      rangesRef.current = [];
      const result = findTextOffsets(editText, query, matchCase);
      offsetsRef.current = result.matches;
      setEditMatches(result.matches);
      setMatchCount(result.matches.length);
      setTruncated(result.truncated);
      setActiveIndex((prev) =>
        result.matches.length === 0 ? 0 : Math.min(prev, result.matches.length - 1),
      );
      return;
    }

    offsetsRef.current = [];
    setEditMatches([]);
    const root = searchRootRef.current;
    if (root === null) {
      rangesRef.current = [];
      setMatchCount(0);
      setTruncated(false);
      clearDocumentFindHighlights(ownerRef.current);
      return;
    }
    const result = collectDomTextMatches(root, query, matchCase);
    rangesRef.current = result.matches;
    setMatchCount(result.matches.length);
    setTruncated(result.truncated);
    setActiveIndex((prev) =>
      result.matches.length === 0 ? 0 : Math.min(prev, result.matches.length - 1),
    );
  }, [
    contentSignature,
    domRevision,
    editText,
    enabled,
    isEditing,
    matchCase,
    open,
    query,
    searchRootRef,
  ]);

  // Sync active highlight and scroll active match into view.
  useEffect(() => {
    const total = isEditing ? offsetsRef.current.length : rangesRef.current.length;
    if (!enabled || !open || query.length === 0 || total === 0) {
      clearDocumentFindHighlights(ownerRef.current);
      shouldScrollRef.current = false;
      return;
    }
    const clampedIndex = Math.min(activeIndex, total - 1);
    if (isEditing) {
      const offset = offsetsRef.current[clampedIndex];
      const textarea = editorTextareaRef.current;
      if (offset !== undefined && textarea !== null && shouldScrollRef.current) {
        shouldScrollRef.current = false;
        onBeforeScrollRef.current?.();
        scrollTextareaMatchIntoView(textarea, offset.start, offset.end);
      }
      return;
    }
    const ranges = rangesRef.current;
    const activeRange = ranges[clampedIndex];
    syncDocumentFindHighlights(ownerRef.current, ranges, activeRange);
    if (activeRange !== undefined && shouldScrollRef.current) {
      shouldScrollRef.current = false;
      onBeforeScrollRef.current?.();
      const scrollport = scrollportRef.current;
      scrollRangeIntoView(activeRange, scrollport);
      if (scrollport !== null) onAfterScrollRef.current?.(scrollport);
    }
  }, [
    activeIndex,
    contentSignature,
    domRevision,
    editorTextareaRef,
    enabled,
    isEditing,
    matchCase,
    matchCount,
    navTick,
    open,
    query,
    scrollportRef,
  ]);

  // Bind Cmd/Ctrl+F (and Cmd/Ctrl+G / F3 while open) scoped to this document pane.
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return undefined;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      const host = previewRef.current;
      if (host === null) return;
      const pane = host.closest("[data-dockkit-pane], [data-dockkit-float]");
      const active = document.activeElement;
      const inPane =
        active instanceof Node &&
        (host.contains(active) || (pane !== null && pane.contains(active)));
      if (!inPane) return;

      const primary = event.metaKey || event.ctrlKey;
      if (primary && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "f") {
        event.preventDefault();
        event.stopPropagation();
        openFind();
        return;
      }
      if (!open) return;
      if (
        (primary && !event.altKey && event.key.toLowerCase() === "g") ||
        (!primary && !event.altKey && event.key === "F3")
      ) {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) prevMatch();
        else nextMatch();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [enabled, nextMatch, open, openFind, prevMatch, previewRef]);

  return {
    open,
    query,
    matchCase,
    matchCount,
    activeIndex,
    truncated,
    editMatches,
    inputRef,
    openFind,
    toggleFind,
    closeFind,
    setQuery,
    toggleMatchCase,
    nextMatch,
    prevMatch,
  };
}
