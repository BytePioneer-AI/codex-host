/** PDF page presentation; binary content and tab information come from the document owner. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentType,
  type CSSProperties,
  type ReactNode,
} from "react";
import { Button } from "@deepseek-ai/dsh-client-ui-primitives";
import type { PropsLocale, PropsStore } from "@deepseek-ai/dsh-client-ui-slots";
import type { TabId } from "@deepseek-ai/dsh-client-ui-dockkit";
import type { DocumentPreviewProps } from "../document/contract.ts";
import type { PdfStore, PdfView } from "./store.ts";
import {
  collectPdfPageMetrics,
  resolvePdfAnchorScrollTop,
  resolvePdfReadingAnchor,
  type PdfReadingAnchor,
} from "./anchor.ts";
import { renderPdfPage, type PdfDocument, type PdfPageSize, type PdfTextTask } from "./document.ts";
import { openPdf } from "./runtime.ts";
import { PdfWorkerFailure } from "./errors.ts";
import { pdfTextRenderer, scheduleOffscreenTextReclaim } from "./text.ts";
import {
  isScrollportRestoring,
  notifyScrollportLayoutChange,
  registerScrollTargetResolver,
} from "../scroll-restore.ts";
import { flushDirtyViewWriters } from "../view-persistence.ts";
import type { ZoomViewportProps } from "../zoom/ZoomViewport.tsx";
import type { ZoomLabels, ZoomPreference } from "../zoom/types.ts";
import type {} from "./locales.ts";
import css from "./PdfBody.module.css";

/** A record's viewing preferences survive body unmounts and leave with the tab. */
export interface PdfBodyInjected {
  /**
   * Retain viewing preferences until the tab record ends.
   * @param tabId - owning tab.
   * @param signal - tab-record lifetime, not body visibility.
   */
  readonly retainTab: (tabId: TabId, signal: AbortSignal) => void;
  /** Main-bundle viewport reused by the lazy PDF body. */
  readonly ZoomViewport: ComponentType<ZoomViewportProps>;
  /** Main-bundle class implementing fit-width and fixed-size surfaces. */
  readonly zoomSurfaceClass: string;
}

/** Standard document props plus the PDF entry's locale, viewing store, and lifetime callback. */
export type PdfBodyProps = DocumentPreviewProps &
  PropsLocale<"sidebarPdf"> &
  PropsStore<PdfStore> &
  PdfBodyInjected;

type LoadState =
  | {
      readonly kind: "loaded";
      readonly data: Uint8Array<ArrayBuffer>;
      readonly document: PdfDocument;
      readonly defaultPageSize?: PdfPageSize;
    }
  | { readonly kind: "failed"; readonly data: Uint8Array<ArrayBuffer>; readonly error: unknown };

const DEFAULT_PDF_VIEW: PdfView = { page: 1 };
const FIT_WIDTH: ZoomPreference = { kind: "fit-width" };

function zoomBoxStyle(size: PdfPageSize): CSSProperties {
  return {
    "--document-zoom-width": `${size.width}px`,
    aspectRatio: `${size.width} / ${size.height}`,
  } as CSSProperties;
}

/**
 * Present a PDF with tab-local viewing preferences and component-owned rendering resources.
 * @param props - complete bytes, framework-owned tab/store/locale seats, and main-bundle loading content.
 * @returns the PDF reader.
 */
export function PdfBody(props: PdfBodyProps & { readonly loading: ReactNode }): ReactNode {
  const { tab } = props.useTabInfo();
  const storedView = props.useStore((state) => state.byTab[tab.id]);
  const view =
    storedView !== undefined &&
    (storedView.contentId === undefined || storedView.contentId === tab.contentId)
      ? storedView
      : DEFAULT_PDF_VIEW;
  const data = props.content.kind === "bytes" ? props.content.data : undefined;
  const [load, setLoad] = useState<LoadState>();
  const [attempt, setAttempt] = useState(0);
  const [measuredPageWidth, setMeasuredPageWidth] = useState<number>();
  const [renderZoom, setRenderZoom] = useState(1);
  const { retainTab, actions, t, ZoomViewport, zoomSurfaceClass, scrollportRef } = props;
  const bodyRef = useRef<HTMLElement | null>(null);
  const scrollportElRef = useRef<HTMLElement | null>(null);
  const scrollCleanupRef = useRef<(() => void) | undefined>(undefined);
  const sizedPagesRef = useRef<Set<number>>(new Set());
  const savedAnchorRef = useRef<PdfReadingAnchor>({
    page: view.page,
    offsetRatio: view.pageOffsetRatio ?? 0,
  });
  savedAnchorRef.current = {
    page: view.page,
    offsetRatio: view.pageOffsetRatio ?? 0,
  };
  const pageWidth =
    measuredPageWidth ?? (load?.kind === "loaded" ? load.defaultPageSize?.width : undefined);
  const preference = view.zoom ?? FIT_WIDTH;
  const labels: ZoomLabels = {
    controls: t("zoomControls"),
    menu: t("zoomMenu"),
    out: t("zoomOut"),
    into: t("zoomIn"),
    fitWidth: t("zoomFitWidth"),
    value: (percent) => t("zoomValue", { percent }),
  };

  const recordAnchorFromScrollport = useCallback(
    (node: HTMLElement | null): void => {
      const container = bodyRef.current;
      if (node === null || container === null) return;
      if (isScrollportRestoring(node)) return;
      if (node.clientWidth <= 0 || node.clientHeight <= 0) return;
      const saved = savedAnchorRef.current;
      if (
        node.scrollTop === 0 &&
        node.scrollHeight <= node.clientHeight &&
        (saved.page > 1 || saved.offsetRatio > 0)
      ) {
        return;
      }
      const anchor = resolvePdfReadingAnchor(
        node.scrollTop,
        collectPdfPageMetrics(node, container),
      );
      if (anchor === undefined) return;
      savedAnchorRef.current = anchor;
      actions.page(tab.id, anchor.page, tab.contentId, anchor.offsetRatio);
    },
    [actions, tab.contentId, tab.id],
  );

  const recordAnchorRef = useRef(recordAnchorFromScrollport);
  recordAnchorRef.current = recordAnchorFromScrollport;

  const setPreference = useCallback(
    (value: ZoomPreference): void => {
      actions.zoom(tab.id, value, tab.contentId);
      if (typeof requestAnimationFrame === "function") {
        requestAnimationFrame(() => {
          recordAnchorRef.current(scrollportElRef.current);
        });
      }
    },
    [actions, tab.contentId, tab.id],
  );

  const handlePageSettled = useCallback((page: number): void => {
    sizedPagesRef.current.add(page);
    notifyScrollportLayoutChange(scrollportElRef.current);
  }, []);

  const handleScrollportRef = useCallback(
    (node: HTMLElement | null): void => {
      if (scrollportElRef.current !== node) {
        scrollCleanupRef.current?.();
        scrollCleanupRef.current = undefined;
        registerScrollTargetResolver(scrollportElRef.current, null);
        scrollportElRef.current = node;
        if (node !== null) {
          registerScrollTargetResolver(node, (scrollport, fallback) => {
            const container = bodyRef.current;
            const anchor = savedAnchorRef.current;
            if (container === null) return undefined;
            if (anchor.page <= 1 && anchor.offsetRatio <= 0) return undefined;
            const metrics = collectPdfPageMetrics(scrollport as HTMLElement, container);
            const targetTop = resolvePdfAnchorScrollTop(anchor, metrics);
            if (targetTop === undefined) return undefined;
            const lastPage = metrics[metrics.length - 1]?.page ?? 1;
            const clampedPage = Math.min(Math.max(1, Math.floor(anchor.page)), lastPage);
            return {
              top: targetTop,
              left: fallback.left,
              provisional: !sizedPagesRef.current.has(clampedPage),
            };
          });
          const onScroll = (): void => {
            recordAnchorRef.current(node);
          };
          node.addEventListener("scroll", onScroll, { passive: true });
          scrollCleanupRef.current = () => {
            node.removeEventListener("scroll", onScroll);
          };
        }
      }
      scrollportRef(node);
    },
    [scrollportRef],
  );

  useEffect(() => {
    retainTab(tab.id, tab.signal);
    return () => {
      scrollCleanupRef.current?.();
      scrollCleanupRef.current = undefined;
      registerScrollTargetResolver(scrollportElRef.current, null);
      scrollportElRef.current = null;
      flushDirtyViewWriters();
    };
  }, [retainTab, tab.id, tab.signal]);
  useEffect(() => {
    if (data === undefined || tab.signal.aborted) return;
    let disposed = false;
    let workerFailed = false;
    const lifetime = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, tab.signal]);
    sizedPagesRef.current.clear();
    setLoad(undefined);
    setMeasuredPageWidth(undefined);
    const session = openPdf(data, signal, (error) => {
      workerFailed = true;
      lifetime.abort();
      if (!disposed && !tab.signal.aborted) setLoad({ kind: "failed", data, error });
    });
    void session.document
      .then(async (document) => {
        let defaultPageSize: PdfPageSize | undefined;
        if (document.numPages >= 1 && !disposed && !workerFailed && !signal.aborted) {
          try {
            const firstPage = await document.getPage(1);
            try {
              const viewport = firstPage.getViewport({ scale: 96 / 72 });
              if (viewport.width > 0 && viewport.height > 0) {
                defaultPageSize = { width: viewport.width, height: viewport.height };
              }
            } finally {
              firstPage.cleanup();
            }
          } catch {
            // Worker failures are surfaced via onFailure; page-level errors surface through PdfPage.
          }
        }
        if (!disposed && !workerFailed && !signal.aborted) {
          setLoad({
            kind: "loaded",
            data,
            document,
            ...(defaultPageSize !== undefined ? { defaultPageSize } : {}),
          });
        }
      })
      .catch((error: unknown) => {
        if (!disposed && !workerFailed && !signal.aborted) setLoad({ kind: "failed", data, error });
      });
    return () => {
      disposed = true;
      lifetime.abort();
      void session.dispose();
    };
  }, [data, tab.signal, attempt]);
  if (data === undefined)
    return (
      <p className={css.status} role="alert">
        {t("unsupported")}
      </p>
    );
  if (load?.data !== data) return props.loading;
  if (load.kind === "failed") {
    return (
      <div className={css.status} role="alert">
        <span>{failureText(load.error, t)}</span>
        <Button
          size="sm"
          onClick={() => {
            setAttempt((value) => value + 1);
          }}
        >
          {t("retry")}
        </Button>
      </div>
    );
  }
  const pages = (
    <section ref={bodyRef} className={css.body} data-pdf-preview>
      {Array.from({ length: load.document.numPages }, (_, index) => (
        <PdfPage
          key={index}
          document={load.document}
          page={index + 1}
          requested={
            view.page === index + 1 ||
            (index === 0 && (view.page <= 1 || load.defaultPageSize === undefined))
          }
          defaultPageSize={load.defaultPageSize}
          onSettled={handlePageSettled}
          signal={tab.signal}
          onWidth={index === 0 ? setMeasuredPageWidth : undefined}
          zoom={renderZoom}
          zoomSurfaceClass={zoomSurfaceClass}
          t={t}
        />
      ))}
    </section>
  );
  return (
    <ZoomViewport
      touchZoom
      preference={preference}
      intrinsicWidth={pageWidth}
      horizontalInset={24}
      labels={labels}
      signal={tab.signal}
      scrollportRef={handleScrollportRef}
      onPreference={setPreference}
      onRenderZoom={setRenderZoom}
    >
      {pages}
    </ZoomViewport>
  );
}

function reclaimCanvas(node: HTMLCanvasElement | null): void {
  if (node === null) return;
  if (node.width !== 0) node.width = 0;
  if (node.height !== 0) node.height = 0;
}

function PdfPage({
  document,
  page,
  requested: initiallyRequested,
  defaultPageSize,
  onSettled,
  signal,
  onWidth,
  zoom,
  zoomSurfaceClass,
  t,
}: {
  readonly document: PdfDocument;
  readonly page: number;
  readonly requested: boolean;
  readonly defaultPageSize: PdfPageSize | undefined;
  readonly onSettled: (page: number) => void;
  readonly signal: AbortSignal;
  readonly onWidth: ((width: number) => void) | undefined;
  readonly zoom: number;
  readonly zoomSurfaceClass: string;
} & PropsLocale<"sidebarPdf">): ReactNode {
  const host = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const text = useRef<HTMLDivElement>(null);
  const [pageSize, setPageSize] = useState<PdfPageSize>();
  const [requested, setRequested] = useState(initiallyRequested);
  const [visible, setVisible] = useState(initiallyRequested);
  const renderedZoom = useRef<number | undefined>(undefined);
  const pendingRender = useRef(Promise.resolve());
  const textTask = useRef<PdfTextTask | undefined>(undefined);
  const [state, setState] = useState<"loading" | "ready">("loading");
  const [failure, setFailure] = useState<{ readonly error: unknown }>();
  const [attempt, setAttempt] = useState(0);
  useLayoutEffect(() => {
    if (state === "ready" || failure !== undefined) {
      onSettled(page);
    }
  }, [state, failure, page, onSettled]);
  useEffect(() => {
    // A zoomed surface can remain visible after its narrower page wrapper has
    // scrolled out horizontally. Observe the sized surface container once ready
    // so reclaiming the canvas backing store never collapses the observed box.
    const node =
      state === "ready" ? (surface.current as HTMLDivElement) : (host.current as HTMLDivElement);
    if (typeof IntersectionObserver === "undefined") {
      setRequested(true);
      setVisible(true);
      return;
    }
    let disposed = false;
    const observer = new IntersectionObserver(
      (entries) => {
        if (disposed) return;
        const latest = entries.at(-1);
        if (latest === undefined) return;
        const intersects = latest.isIntersecting;
        setVisible(intersects);
        if (intersects) setRequested(true);
      },
      { rootMargin: "100% 0px" },
    );
    observer.observe(node);
    return () => {
      disposed = true;
      observer.disconnect();
    };
  }, [page, state]);
  useEffect(() => {
    const node = canvas.current;
    return () => {
      textTask.current?.cancel();
      textTask.current = undefined;
      reclaimCanvas(node);
      renderedZoom.current = undefined;
    };
  }, [document, page]);
  useEffect(() => {
    if (!visible) {
      reclaimCanvas(canvas.current);
      renderedZoom.current = undefined;
      if (textTask.current === undefined) return;
      return scheduleOffscreenTextReclaim(text.current, () => {
        textTask.current?.cancel();
        textTask.current = undefined;
      });
    }
    if (!requested) return;
    setFailure(undefined);
    if (renderedZoom.current === zoom) return;
    const node = canvas.current as HTMLCanvasElement;
    const lifetime = new AbortController();
    const renderSignal = AbortSignal.any([lifetime.signal, signal]);
    let newText: PdfTextTask | undefined;
    // PDF.js shares a page proxy across renders; its cancelled task must finish
    // cleanup before another render starts. Visible pages keep their bitmap
    // intact during re-render; offscreen pages reclaim their backing store.
    pendingRender.current = pendingRender.current
      .then(async () => {
        renderSignal.throwIfAborted();
        const buffer = node.ownerDocument.createElement("canvas");
        try {
          await renderPdfPage(
            document,
            page,
            buffer,
            renderSignal,
            window.devicePixelRatio * zoom,
            textTask.current === undefined
              ? (pdfPage, viewport) => {
                  newText = pdfTextRenderer(text.current as HTMLDivElement, (mountedTask) => {
                    textTask.current = mountedTask;
                    if (newText === mountedTask) newText = undefined;
                  })(pdfPage, viewport);
                  return newText;
                }
              : undefined,
            (size) => {
              renderSignal.throwIfAborted();
              const context = node.getContext("2d");
              if (context === null) throw new Error("PDF canvas has no 2D context");
              node.width = buffer.width;
              node.height = buffer.height;
              node.style.setProperty("--pdf-page-width", `${size.width}px`);
              node.style.setProperty("--pdf-page-height", `${size.height}px`);
              context.drawImage(buffer, 0, 0);
              setPageSize((prev) =>
                prev !== undefined && prev.width === size.width && prev.height === size.height
                  ? prev
                  : size,
              );
              onWidth?.(size.width);
              setState("ready");
            },
          );
          renderSignal.throwIfAborted();
          textTask.current ??= newText;
          newText = undefined;
          renderedZoom.current = zoom;
        } finally {
          buffer.width = buffer.height = 0;
          if (newText?.mounted?.() !== true) newText?.cancel();
        }
      })
      .catch((error: unknown) => {
        if (!renderSignal.aborted) setFailure({ error });
      });
    return () => {
      lifetime.abort();
      if (newText?.mounted?.() !== true) newText?.cancel();
    };
  }, [document, page, requested, visible, zoom, signal, attempt, onWidth]);
  const pageStyle =
    pageSize === undefined
      ? undefined
      : ({
          "--pdf-page-width": `${pageSize.width}px`,
          "--pdf-page-height": `${pageSize.height}px`,
        } as CSSProperties);
  const surfaceStyle =
    pageSize === undefined
      ? ({ "--document-zoom-width": "0px" } as CSSProperties)
      : zoomBoxStyle(pageSize);
  const placeholderSize = pageSize ?? defaultPageSize;
  const placeholderStyle =
    placeholderSize === undefined ? undefined : zoomBoxStyle(placeholderSize);
  const placeholderClass =
    placeholderSize === undefined ? css.placeholder : `${css.placeholder} ${zoomSurfaceClass}`;
  return (
    <div ref={host} className={css.page} data-pdf-page={page} style={pageStyle}>
      {failure === undefined &&
        state !== "ready" &&
        (requested ? (
          <div
            className={placeholderClass}
            style={placeholderStyle}
            role="status"
            aria-label={t("rendering")}
          />
        ) : (
          <div className={placeholderClass} style={placeholderStyle} />
        ))}
      {failure !== undefined && (
        <div className={css.status} role="alert">
          <span>{failureText(failure.error, t)}</span>
          <Button
            size="sm"
            onClick={() => {
              setAttempt((value) => value + 1);
            }}
          >
            {t("retry")}
          </Button>
        </div>
      )}
      <div
        ref={surface}
        className={`${css.surface} ${zoomSurfaceClass}`}
        data-document-zoom-surface
        style={surfaceStyle}
        hidden={state !== "ready"}
      >
        <canvas
          ref={canvas}
          className={css.canvas}
          role="img"
          aria-label={t("pageImage", { page })}
        />
        <div ref={text} className={css.text} data-pdf-text />
      </div>
    </div>
  );
}

function failureText(error: unknown, t: PropsLocale<"sidebarPdf">["t"]): string {
  if (error instanceof PdfWorkerFailure) return t("workerFailed");
  if (error instanceof Error && error.name === "PasswordException") return t("password");
  return t("failed", { message: error instanceof Error ? error.message : String(error) });
}
