/** Floating code preview card for inline workspace file paths hovered in chat messages. */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode, RefObject } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import {
  FileTypeIcon,
  classifyFileType,
  usePortalContainer,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewInjected, ChatViewSlotProps, OpenFileOptions } from "../contract/slots.ts";
import {
  INLINE_FILE_HOVER_CLOSE_GRACE_MS,
  INLINE_FILE_HOVER_DELAY_MS,
  computeHoverPreviewWindow,
  extractHoverTargetFromElement,
  hoverPreviewErrorKey,
  type HoverPreviewErrorKey,
  type InlineFileHoverTarget,
} from "./inline-file-hover.ts";
import css from "./InlineFileHoverPreview.module.css";

interface CachedSnippet {
  readonly offset: number;
  readonly lines: readonly string[];
  readonly eof: boolean;
  readonly fetchedAt: number;
}

type PreviewLoadState =
  | { readonly kind: "loading" }
  | {
      readonly kind: "ready";
      readonly offset: number;
      readonly lines: readonly string[];
      readonly eof: boolean;
    }
  | { readonly kind: "error"; readonly errorKey: HoverPreviewErrorKey };

interface ActiveHover {
  readonly anchor: HTMLElement;
  readonly target: InlineFileHoverTarget;
}

const CACHE_TTL_MS = 15_000;
const CACHE_MAX_ENTRIES = 24;
const VIEWPORT_MARGIN = 10;
const ANCHOR_GAP = 8;
const CARD_MAX_WIDTH = 460;

export function InlineFileHoverPreview({
  containerRef,
  readFilePreview,
  openFile,
  t,
}: {
  readonly containerRef: RefObject<HTMLDivElement | null>;
  readonly readFilePreview: ChatViewInjected["readFilePreview"];
  readonly openFile: (path: string, options?: OpenFileOptions) => void;
  readonly t: ChatViewSlotProps["t"];
}): ReactNode {
  const portalContainer = usePortalContainer();
  const [active, setActive] = useState<ActiveHover | null>(null);
  const [loadState, setLoadState] = useState<PreviewLoadState>({ kind: "loading" });
  const [pos, setPos] = useState<{
    readonly left: number;
    readonly top: number;
    readonly width: number;
  } | null>(null);

  const cardRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef<ActiveHover | null>(null);
  activeRef.current = active;
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cacheRef = useRef<Map<string, CachedSnippet>>(new Map());

  const clearOpenTimer = useCallback(() => {
    if (openTimerRef.current !== null) {
      clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
  }, []);

  const clearCloseTimer = useCallback(() => {
    if (closeTimerRef.current !== null) {
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }, []);

  const dismiss = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    setActive(null);
  }, [clearOpenTimer, clearCloseTimer]);

  const scheduleClose = useCallback(() => {
    clearOpenTimer();
    clearCloseTimer();
    closeTimerRef.current = setTimeout(() => {
      closeTimerRef.current = null;
      setActive(null);
    }, INLINE_FILE_HOVER_CLOSE_GRACE_MS);
  }, [clearOpenTimer, clearCloseTimer]);

  useEffect(() => {
    const container = containerRef.current;
    if (container === null || readFilePreview === undefined) return;

    const onPointerOver = (event: PointerEvent): void => {
      if (event.pointerType === "touch") return;
      const targetEl = event.target instanceof Element ? event.target : null;
      const found = extractHoverTargetFromElement(targetEl);
      if (found === undefined) return;
      clearCloseTimer();
      if (
        activeRef.current !== null &&
        activeRef.current.anchor === found.anchor &&
        activeRef.current.target.path === found.target.path &&
        activeRef.current.target.startLine === found.target.startLine &&
        activeRef.current.target.endLine === found.target.endLine
      ) {
        return;
      }
      clearOpenTimer();
      openTimerRef.current = setTimeout(() => {
        openTimerRef.current = null;
        if (!found.anchor.isConnected) return;
        setActive(found);
      }, INLINE_FILE_HOVER_DELAY_MS);
    };

    const onPointerOut = (event: PointerEvent): void => {
      if (event.pointerType === "touch") return;
      const fromEl = event.target instanceof Element ? event.target : null;
      const fromFound = extractHoverTargetFromElement(fromEl);
      if (fromFound === undefined) return;
      const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
      if (
        related !== null &&
        (fromFound.anchor.contains(related) || cardRef.current?.contains(related))
      ) {
        return;
      }
      clearOpenTimer();
      if (activeRef.current !== null) {
        scheduleClose();
      }
    };

    const onPointerDown = (): void => {
      dismiss();
    };

    container.addEventListener("pointerover", onPointerOver);
    container.addEventListener("pointerout", onPointerOut);
    container.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      container.removeEventListener("pointerover", onPointerOver);
      container.removeEventListener("pointerout", onPointerOut);
      container.removeEventListener("pointerdown", onPointerDown, true);
      clearOpenTimer();
      clearCloseTimer();
    };
  }, [containerRef, readFilePreview, clearOpenTimer, clearCloseTimer, scheduleClose, dismiss]);

  // Dismiss on Escape or scroll outside the preview card itself.
  useEffect(() => {
    if (active === null) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        dismiss();
      }
    };
    const onScroll = (event: Event): void => {
      const target = event.target;
      if (target instanceof Node && cardRef.current?.contains(target)) return;
      dismiss();
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", dismiss);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", dismiss);
    };
  }, [active, dismiss]);

  // Fetch file snippet via the existing workspaceFiles.read interface.
  useEffect(() => {
    if (active === null || readFilePreview === undefined) return;
    const { path, startLine, endLine } = active.target;
    const windowSpec = computeHoverPreviewWindow(startLine, endLine);
    const cacheKey = `${path}:${windowSpec.offset}:${windowSpec.limit}`;
    const cached = cacheRef.current.get(cacheKey);
    if (cached !== undefined && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
      setLoadState({
        kind: "ready",
        offset: cached.offset,
        lines: cached.lines,
        eof: cached.eof,
      });
      return;
    }

    const controller = new AbortController();
    setLoadState({ kind: "loading" });
    void readFilePreview(
      path,
      { offset: windowSpec.offset, limit: windowSpec.limit },
      controller.signal,
    )
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result.ok) {
          setLoadState({ kind: "error", errorKey: hoverPreviewErrorKey(result.error.code) });
          return;
        }
        const lines = result.value.lines === 0 ? [] : result.value.text.split("\n");
        const entry: CachedSnippet = {
          offset: result.value.offset,
          lines,
          eof: result.value.eof,
          fetchedAt: Date.now(),
        };
        cacheRef.current.delete(cacheKey);
        cacheRef.current.set(cacheKey, entry);
        while (cacheRef.current.size > CACHE_MAX_ENTRIES) {
          const oldest = cacheRef.current.keys().next().value;
          if (oldest === undefined) break;
          cacheRef.current.delete(oldest);
        }
        setLoadState({
          kind: "ready",
          offset: entry.offset,
          lines: entry.lines,
          eof: entry.eof,
        });
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setLoadState({
          kind: "error",
          errorKey: "fileHover.unavailable",
        });
      });

    return () => {
      controller.abort();
    };
  }, [active, readFilePreview]);

  // Position floating card without overflow or flicker.
  useLayoutEffect(() => {
    if (active === null) {
      setPos(null);
      return;
    }
    const place = (): void => {
      const rect = active.anchor.getBoundingClientRect();
      const width = Math.min(CARD_MAX_WIDTH, window.innerWidth - VIEWPORT_MARGIN * 2);
      const cardHeight = cardRef.current?.offsetHeight ?? 240;
      const belowTop = rect.bottom + ANCHOR_GAP;
      const fitsBelow = belowTop + cardHeight <= window.innerHeight - VIEWPORT_MARGIN;
      const aboveTop = rect.top - cardHeight - ANCHOR_GAP;
      const top = fitsBelow
        ? belowTop
        : aboveTop >= VIEWPORT_MARGIN
          ? aboveTop
          : Math.max(VIEWPORT_MARGIN, window.innerHeight - cardHeight - VIEWPORT_MARGIN);
      const left = Math.max(
        VIEWPORT_MARGIN,
        Math.min(rect.left, window.innerWidth - width - VIEWPORT_MARGIN),
      );
      setPos({ left, top, width });
    };
    place();
    const card = cardRef.current;
    if (card === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(place);
    observer.observe(card);
    return () => {
      observer.disconnect();
    };
  }, [active, loadState.kind]);

  if (active === null || readFilePreview === undefined) return null;

  const { path, startLine, endLine } = active.target;
  const windowSpec = computeHoverPreviewWindow(startLine, endLine);
  const fileName = path.split(/[\\/]/u).at(-1) ?? path;
  const lineRangeText =
    startLine === undefined
      ? null
      : endLine !== undefined && endLine > startLine
        ? `L${startLine}–${endLine}`
        : `L${startLine}`;

  const card = (
    <div
      ref={cardRef}
      className={css.card}
      role="dialog"
      aria-label={t("fileHover.previewAria", { path })}
      data-inline-file-hover-preview=""
      style={
        pos === null
          ? ({ visibility: "hidden", left: 0, top: 0 } as CSSProperties)
          : ({ left: pos.left, top: pos.top, width: pos.width } as CSSProperties)
      }
      onPointerEnter={() => {
        clearCloseTimer();
      }}
      onPointerLeave={(event) => {
        const related = event.relatedTarget instanceof Node ? event.relatedTarget : null;
        if (related !== null && active.anchor.contains(related)) return;
        scheduleClose();
      }}
    >
      <div className={css.header}>
        <FileTypeIcon kind={classifyFileType(fileName)} size={15} className={css.fileIcon} />
        <span className={css.path} title={path}>
          {path}
        </span>
        {lineRangeText !== null && <span className={css.lineRange}>{lineRangeText}</span>}
        <button
          type="button"
          className={css.openButton}
          onClick={() => {
            dismiss();
            openFile(path, startLine === undefined ? undefined : { line: startLine });
          }}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <rect
              x="2"
              y="2.5"
              width="12"
              height="11"
              rx="2"
              stroke="currentColor"
              strokeWidth="1.3"
            />
            <path d="M10 2.5V13.5" stroke="currentColor" strokeWidth="1.3" />
          </svg>
          <span>{t("fileHover.openInSidebar")}</span>
        </button>
      </div>
      <div className={css.body}>
        {loadState.kind === "loading" && <p className={css.status}>{t("fileHover.loading")}</p>}
        {loadState.kind === "error" && <p className={css.status}>{t(loadState.errorKey)}</p>}
        {loadState.kind === "ready" &&
          (loadState.lines.length === 0 ? (
            <p className={css.status}>
              {t(loadState.offset > 1 ? "fileHover.lineOutOfBounds" : "fileHover.empty")}
            </p>
          ) : (
            <pre className={css.code}>
              <code>
                {loadState.lines.map((lineText, idx) => {
                  const lineNo = loadState.offset + idx;
                  const highlighted =
                    windowSpec.highlightStart !== undefined &&
                    windowSpec.highlightEnd !== undefined &&
                    lineNo >= windowSpec.highlightStart &&
                    lineNo <= windowSpec.highlightEnd;
                  return (
                    <span
                      key={lineNo}
                      className={clsx(css.line, highlighted && css.lineHighlighted)}
                      data-hover-line={lineNo}
                      data-hover-highlighted={highlighted || undefined}
                    >
                      <span className={css.gutter}>{lineNo}</span>
                      <span className={css.lineText}>{lineText === "" ? " " : lineText}</span>
                    </span>
                  );
                })}
              </code>
            </pre>
          ))}
      </div>
    </div>
  );

  return createPortal(card, portalContainer);
}
