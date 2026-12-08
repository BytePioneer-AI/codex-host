import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import clsx from "clsx";
import {
  ResponseAnnotationPopover,
  type ResponseAnnotationLabels,
  type ResponseAnnotationView,
} from "./ResponseAnnotation.tsx";
import {
  restoreResponseAnnotationRange,
  type ResponseAnnotationAnchor,
} from "./response-selection.ts";
import css from "./SelectionActions.module.css";

const HIGHLIGHT_NAME = "codexhost-response-annotation";
const HOVER_HIGHLIGHT_NAME = "codexhost-response-annotation-hover";
const HOVER_HIGHLIGHT_PRIORITY = 1;
const MARK_HEIGHT = 24;
const HIGHLIGHT_HIT_TOLERANCE_X = 1;
const HIGHLIGHT_HIT_TOLERANCE_TOP = 1;
const HIGHLIGHT_HIT_TOLERANCE_BOTTOM = 2;
const INTERACTIVE_CLICK_TARGET = [
  "a",
  "button",
  "input",
  "textarea",
  "select",
  "summary",
  "label",
  "[contenteditable='true']",
  "[data-selection-actions]",
  "[data-code-block-controls]",
].join(",");

/** One attached annotation scoped to a single rendered answer host. */
export interface ResponseAnnotationMarkEntry extends ResponseAnnotationView {
  readonly id: string;
  /** One-based display index in the owning composer's annotation list. */
  readonly index: number;
  readonly anchor?: ResponseAnnotationAnchor | undefined;
}

export interface ResponseAnnotationMarksProps {
  readonly answer: RefObject<HTMLDivElement | null>;
  readonly annotations: readonly ResponseAnnotationMarkEntry[];
  readonly hoveredId?: string | null | undefined;
  readonly editDisabled?: boolean | undefined;
  readonly labels: ResponseAnnotationLabels;
  readonly onHover?: ((id: string | null) => void) | undefined;
  readonly onUpdate?: ((id: string, comment: string | undefined) => void) | undefined;
  readonly onRemove?: ((id: string) => void) | undefined;
}

function hitTestAnnotatedRanges(
  entries: readonly (ResponseAnnotationMarkEntry & { readonly range: Range })[],
  clientX: number,
  clientY: number,
): string | null {
  let bestId: string | null = null;
  let bestSpan = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    const rects = entry.range.getClientRects();
    let hit = false;
    for (let i = 0; i < rects.length; i += 1) {
      const rect = rects[i];
      if (rect === undefined || (rect.width === 0 && rect.height === 0)) continue;
      if (
        clientX >= rect.left - HIGHLIGHT_HIT_TOLERANCE_X &&
        clientX <= rect.right + HIGHLIGHT_HIT_TOLERANCE_X &&
        clientY >= rect.top - HIGHLIGHT_HIT_TOLERANCE_TOP &&
        clientY <= rect.bottom + HIGHLIGHT_HIT_TOLERANCE_BOTTOM
      ) {
        hit = true;
        break;
      }
    }
    if (!hit) continue;
    const span =
      entry.anchor === undefined ? Number.POSITIVE_INFINITY : entry.anchor.end - entry.anchor.start;
    if (bestId === null || span < bestSpan) {
      bestId = entry.id;
      bestSpan = span;
    }
  }
  return bestId;
}

export function lastSelectionRect(range: Range): DOMRect | undefined {
  const rects = range.getClientRects();
  for (let index = rects.length - 1; index >= 0; index -= 1) {
    const rect = rects[index];
    if (rect !== undefined && (rect.width !== 0 || rect.height !== 0)) return rect;
  }
  const fallback = range.getBoundingClientRect();
  return fallback.width === 0 && fallback.height === 0 ? undefined : fallback;
}

/** Paint ranges without changing the Markdown elements or native selection. */
export function highlightResponseRanges(
  ranges: readonly Range[],
  name: string = HIGHLIGHT_NAME,
  priority = 0,
): () => void {
  const registry = globalThis.CSS?.highlights;
  if (ranges.length === 0 || registry === undefined || typeof Highlight === "undefined")
    return () => {};
  const highlight = registry.get(name) ?? new Highlight();
  highlight.priority = priority;
  for (const range of ranges) highlight.add(range);
  registry.set(name, highlight);
  return () => {
    for (const range of ranges) highlight.delete(range);
    if (highlight.size === 0 && registry.get(name) === highlight) registry.delete(name);
  };
}

interface Mark {
  readonly entry: ResponseAnnotationMarkEntry;
  readonly top: number;
}

const NO_MARKS: readonly Mark[] = [];

/**
 * Render `CSS.highlights` range highlights and margin index badges for one
 * rendered answer container, wired entirely through props.
 */
export function ResponseAnnotationMarks({
  answer,
  annotations,
  hoveredId,
  editDisabled = false,
  labels,
  onHover,
  onUpdate,
  onRemove,
}: ResponseAnnotationMarksProps): ReactNode {
  const [openId, setOpenId] = useState<string | null>(null);
  const openIdRef = useRef<string | null>(null);
  openIdRef.current = openId;
  const openAtPointerDownRef = useRef<string | null>(null);
  const [marks, setMarks] = useState(NO_MARKS);
  const rangesRef = useRef<Array<ResponseAnnotationMarkEntry & { range: Range }>>([]);
  const hadActiveMarksRef = useRef(false);
  const [rangesVersion, setRangesVersion] = useState(0);
  const ownedHoverRef = useRef<string | null>(null);
  const onHoverRef = useRef(onHover);
  onHoverRef.current = onHover;

  useEffect(() => {
    return () => {
      if (ownedHoverRef.current !== null) {
        ownedHoverRef.current = null;
        onHoverRef.current?.(null);
      }
    };
  }, []);

  useLayoutEffect(() => {
    const host = answer.current;
    if (host === null || annotations.length === 0) {
      if (!hadActiveMarksRef.current && rangesRef.current.length === 0) return;
      hadActiveMarksRef.current = false;
      rangesRef.current = [];
      setMarks(NO_MARKS);
      setRangesVersion((version) => version + 1);
      return;
    }
    hadActiveMarksRef.current = true;
    let clearHighlight = () => {};
    const place = () => {
      if (!host.isConnected) return;
      const hostTop = host.getBoundingClientRect().top;
      const located = rangesRef.current.flatMap((entry) => {
        const rect = lastSelectionRect(entry.range);
        return rect === undefined
          ? []
          : [{ entry, top: rect.top - hostTop + (rect.height - MARK_HEIGHT) / 2 }];
      });
      located.sort((a, b) => a.top - b.top);
      let nextTop = 0;
      const placed =
        located.length === 0
          ? NO_MARKS
          : located.map((mark) => {
              const top = Math.max(mark.top, nextTop);
              nextTop = top + MARK_HEIGHT + 2;
              return { ...mark, top };
            });
      setMarks((previous) =>
        previous.length === placed.length &&
        previous.every(
          (item, index) =>
            item.entry === placed[index]?.entry &&
            Math.abs(item.top - (placed[index]?.top ?? 0)) < 0.5,
        )
          ? previous
          : placed,
      );
    };
    const restore = () => {
      clearHighlight();
      clearHighlight = () => {};
      if (!host.isConnected) {
        rangesRef.current = [];
        setMarks(NO_MARKS);
        setRangesVersion((version) => version + 1);
        return;
      }
      rangesRef.current = annotations.flatMap((entry) => {
        const range =
          entry.anchor && restoreResponseAnnotationRange(host, entry.anchor, entry.text);
        return range === undefined ? [] : [{ ...entry, range }];
      });
      clearHighlight = highlightResponseRanges(
        rangesRef.current.map(({ range }) => range),
        HIGHLIGHT_NAME,
      );
      setRangesVersion((version) => version + 1);
      place();
    };
    restore();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    resize?.observe(host);
    const mutations =
      typeof MutationObserver === "undefined" ? null : new MutationObserver(restore);
    const markdown = host.firstElementChild;
    if (markdown !== null && !markdown.hasAttribute("data-selection-actions"))
      mutations?.observe(markdown, {
        childList: true,
        characterData: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["hidden", "open"],
      });
    host.addEventListener("scroll", place, true);
    return () => {
      clearHighlight();
      clearHighlight = () => {};
      rangesRef.current = [];
      resize?.disconnect();
      mutations?.disconnect();
      host.removeEventListener("scroll", place, true);
    };
  }, [answer, annotations]);

  useEffect(() => {
    if (openId !== null && !annotations.some((entry) => entry.id === openId)) {
      setOpenId(null);
    }
  }, [annotations, openId]);

  useEffect(() => {
    const host = answer.current;
    if (host === null || annotations.length === 0) return;
    const onPointerDown = (): void => {
      openAtPointerDownRef.current = openIdRef.current;
    };
    const onAnswerClick = (event: MouseEvent): void => {
      const previouslyOpen = openAtPointerDownRef.current;
      openAtPointerDownRef.current = null;
      if (event.defaultPrevented || event.button !== 0 || event.detail > 1) return;
      const selection = host.ownerDocument.defaultView?.getSelection();
      if (selection !== null && selection !== undefined && !selection.isCollapsed) return;
      const target =
        event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
      if (target?.closest(INTERACTIVE_CLICK_TARGET) != null) return;
      const hitId = hitTestAnnotatedRanges(rangesRef.current, event.clientX, event.clientY);
      if (hitId !== null && hitId !== previouslyOpen) setOpenId(hitId);
    };
    host.addEventListener("pointerdown", onPointerDown, true);
    host.addEventListener("click", onAnswerClick);
    return () => {
      host.removeEventListener("pointerdown", onPointerDown, true);
      host.removeEventListener("click", onAnswerClick);
    };
  }, [answer, annotations]);

  useLayoutEffect(() => {
    if (hoveredId === undefined || hoveredId === null) return;
    const hoveredRanges = rangesRef.current
      .filter((entry) => entry.id === hoveredId)
      .map(({ range }) => range);
    return highlightResponseRanges(hoveredRanges, HOVER_HIGHLIGHT_NAME, HOVER_HIGHLIGHT_PRIORITY);
  }, [hoveredId, rangesVersion]);

  return marks.map(({ entry, top }) => {
    const isHovered = hoveredId === entry.id;
    return (
      <div
        key={entry.id}
        className={css.annotationMark}
        style={{ top }}
        data-selection-actions=""
        data-annotation-mark=""
        onPointerEnter={(event) => {
          if (event.pointerType === "touch") return;
          ownedHoverRef.current = entry.id;
          onHover?.(entry.id);
        }}
        onPointerLeave={(event) => {
          if (event.pointerType === "touch") return;
          if (ownedHoverRef.current === entry.id) ownedHoverRef.current = null;
          onHover?.(null);
        }}
        onFocus={(event) => {
          if (event.target instanceof Element && event.target.matches(":focus-visible")) {
            ownedHoverRef.current = entry.id;
            onHover?.(entry.id);
          }
        }}
        onBlur={(event) => {
          if (
            !event.currentTarget.contains(event.relatedTarget as Node | null) &&
            hoveredId === entry.id
          ) {
            if (ownedHoverRef.current === entry.id) ownedHoverRef.current = null;
            onHover?.(null);
          }
        }}
      >
        <ResponseAnnotationPopover
          annotation={entry}
          index={entry.index}
          labels={labels}
          title={labels.label(entry.index)}
          open={openId === entry.id}
          onOpenChange={(next) => {
            setOpenId(next ? entry.id : null);
          }}
          editDisabled={editDisabled}
          onUpdate={
            onUpdate === undefined
              ? undefined
              : (comment) => {
                  onUpdate(entry.id, comment);
                }
          }
          onRemove={
            onRemove === undefined
              ? undefined
              : () => {
                  onRemove(entry.id);
                }
          }
          anchor={
            <span
              className={clsx(css.annotationNumber, isHovered && css.annotationNumberHovered)}
              data-hovered={isHovered || undefined}
              aria-label={labels.label(entry.index)}
            >
              {entry.index}
            </span>
          }
        />
      </div>
    );
  });
}
