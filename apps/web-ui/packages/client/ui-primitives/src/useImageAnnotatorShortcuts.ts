/** Keyboard shortcuts, roving-tabindex fallback, and dialog click/outside-dismiss guards. */
import { useEffect, type RefObject } from "react";
import type { AnnotationTool } from "./image-annotator-core.ts";

const TOOL_SHORTCUTS: Readonly<Record<string, AnnotationTool>> = {
  v: "view",
  r: "rect",
  o: "ellipse",
  a: "arrow",
  p: "pen",
  h: "highlighter",
  t: "text",
  n: "number",
  m: "mosaic",
};

export interface UseImageAnnotatorShortcutsOptions {
  readonly dialogRef: RefObject<HTMLElement | null>;
  readonly dockWrapRef: RefObject<HTMLDivElement | null>;
  readonly toolbarRef: RefObject<HTMLDivElement | null>;
  readonly popoverRef: RefObject<HTMLDivElement | null>;
  readonly styleTriggerRef: RefObject<HTMLButtonElement | null>;
  readonly textEditorRef: RefObject<HTMLTextAreaElement | null>;
  readonly textDraftRef: RefObject<unknown>;
  readonly styleOpenRef: RefObject<boolean>;
  readonly lastDrawEndAtRef: RefObject<number>;
  readonly hasInsert: boolean;
  readonly hasReplace: boolean;
  readonly isImeGuarded: (event: globalThis.KeyboardEvent) => boolean;
  readonly setStyleOpen: (open: boolean) => void;
  readonly commitTextDraft: (save: boolean) => void;
  readonly selectTool: (tool: AnnotationTool) => void;
  readonly handleUndo: () => void;
  readonly handleRedo: () => void;
  readonly handleCopyPng: () => Promise<void>;
  readonly handleCommitToComposer: (mode: "insert" | "replace") => Promise<void>;
}

export function useImageAnnotatorShortcuts({
  dialogRef,
  dockWrapRef,
  toolbarRef,
  popoverRef,
  styleTriggerRef,
  textEditorRef,
  textDraftRef,
  styleOpenRef,
  lastDrawEndAtRef,
  hasInsert,
  hasReplace,
  isImeGuarded,
  setStyleOpen,
  commitTextDraft,
  selectTool,
  handleUndo,
  handleRedo,
  handleCopyPng,
  handleCommitToComposer,
}: UseImageAnnotatorShortcutsOptions): void {
  // Prevent accidental lightbox dismissal right after finishing a canvas drag or when clicking the dock.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const guardClick = (event: MouseEvent) => {
      if (event.target instanceof Node && dockWrapRef.current?.contains(event.target)) {
        return;
      }
      if (event.target instanceof Element && event.target.closest("button, [role='button']")) {
        return;
      }
      if (Date.now() - lastDrawEndAtRef.current < 260) {
        event.stopPropagation();
        event.preventDefault();
      }
    };
    const closeStyleOnOutside = (event: PointerEvent) => {
      if (!styleOpenRef.current) return;
      if (event.target instanceof Node && dockWrapRef.current?.contains(event.target)) return;
      setStyleOpen(false);
    };
    dialog.addEventListener("click", guardClick, true);
    dialog.addEventListener("pointerdown", closeStyleOnOutside, true);
    return () => {
      dialog.removeEventListener("click", guardClick, true);
      dialog.removeEventListener("pointerdown", closeStyleOnOutside, true);
    };
  }, [dialogRef, dockWrapRef, lastDrawEndAtRef, setStyleOpen, styleOpenRef]);

  // Keyboard shortcuts while the lightbox is open.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const target = event.target;
      const composing = isImeGuarded(event);
      if (textDraftRef.current !== null && target === textEditorRef.current) {
        if (event.key === "Escape") {
          if (composing) {
            event.stopImmediatePropagation();
          } else {
            event.preventDefault();
            event.stopImmediatePropagation();
            commitTextDraft(false);
          }
        }
        return;
      }
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        (target instanceof HTMLElement && target.isContentEditable)
      ) {
        return;
      }

      if (event.key === "Escape" && styleOpenRef.current) {
        event.preventDefault();
        event.stopImmediatePropagation();
        const focusInsidePopover =
          document.activeElement instanceof Node &&
          popoverRef.current?.contains(document.activeElement) === true;
        setStyleOpen(false);
        if (focusInsidePopover) {
          styleTriggerRef.current?.focus();
        }
        return;
      }

      const mod = event.ctrlKey || event.metaKey;
      const lower = event.key.toLowerCase();

      if (mod && lower === "z" && !event.shiftKey) {
        event.preventDefault();
        event.stopImmediatePropagation();
        handleUndo();
        return;
      }
      if (mod && (lower === "y" || (lower === "z" && event.shiftKey))) {
        event.preventDefault();
        event.stopImmediatePropagation();
        handleRedo();
        return;
      }
      if (mod && event.key === "Enter" && !event.repeat && (hasReplace || hasInsert)) {
        event.preventDefault();
        event.stopImmediatePropagation();
        void handleCommitToComposer(hasReplace ? "replace" : "insert");
        return;
      }
      if (mod && lower === "c" && !window.getSelection()?.toString()) {
        event.preventDefault();
        event.stopImmediatePropagation();
        void handleCopyPng();
        return;
      }

      if (!mod && !event.altKey) {
        const mapped = TOOL_SHORTCUTS[lower];
        if (mapped !== undefined) {
          event.preventDefault();
          event.stopImmediatePropagation();
          selectTool(mapped);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    commitTextDraft,
    handleCommitToComposer,
    handleCopyPng,
    handleRedo,
    handleUndo,
    hasInsert,
    hasReplace,
    isImeGuarded,
    popoverRef,
    selectTool,
    setStyleOpen,
    styleOpenRef,
    styleTriggerRef,
    textDraftRef,
    textEditorRef,
  ]);

  // Lightweight roving-tabindex fallback when native `focusgroup` is not supported by the browser.
  useEffect(() => {
    const bar = toolbarRef.current;
    if (bar === null || "focusGroup" in HTMLElement.prototype) return;

    const controls = () => Array.from(bar.querySelectorAll<HTMLButtonElement>("button"));
    const itemsList = controls();
    itemsList.forEach((button, index) => {
      button.tabIndex = index === 0 ? 0 : -1;
    });

    const onFocusIn = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLButtonElement) || !bar.contains(target)) return;
      for (const button of controls()) {
        button.tabIndex = button === target ? 0 : -1;
      }
    };

    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const target = event.target;
      if (!(target instanceof HTMLButtonElement) || !bar.contains(target)) return;
      const list = controls();
      const idx = list.indexOf(target);
      if (idx === -1) return;
      const rtl = window.getComputedStyle(bar).direction === "rtl";
      let nextIdx: number | null = null;
      if (event.key === "ArrowRight") nextIdx = (idx + (rtl ? -1 : 1) + list.length) % list.length;
      else if (event.key === "ArrowLeft")
        nextIdx = (idx + (rtl ? 1 : -1) + list.length) % list.length;
      else if (event.key === "Home") nextIdx = 0;
      else if (event.key === "End") nextIdx = list.length - 1;
      if (nextIdx === null) return;
      event.preventDefault();
      const nextButton = list[nextIdx];
      if (nextButton !== undefined) {
        for (const button of list) button.tabIndex = button === nextButton ? 0 : -1;
        nextButton.focus();
      }
    };

    bar.addEventListener("focusin", onFocusIn);
    bar.addEventListener("keydown", onKeyDown);
    return () => {
      bar.removeEventListener("focusin", onFocusIn);
      bar.removeEventListener("keydown", onKeyDown);
    };
  }, [hasInsert, hasReplace, toolbarRef]);
}
