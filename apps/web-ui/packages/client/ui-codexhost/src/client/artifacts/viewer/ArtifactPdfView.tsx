/** Native offline PDF artifact reader reusing the repository's lazy PDF.js Worker & TextLayer pipeline. */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import clsx from "clsx";
import {
  Add01Icon,
  ArrowExpand01Icon,
  ArrowLeft01Icon,
  ArrowRight01Icon,
  Download01Icon,
  LinkSquare02Icon,
  Pdf01Icon,
  RefreshIcon,
  Remove01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { Button, Skeleton, Tooltip, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  PdfDocument,
  PdfPageSize,
  PdfSession,
  RenderPdfText,
} from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/src/client/pdf/document.ts";
import { canOpenArtifactLocally, triggerArtifactLocalOpen } from "../artifacts-api-extra.ts";
import { artifactsStore } from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { ArtifactAskAgentPill } from "./ArtifactAskAgentPill.tsx";
import { downloadArtifactBytes, readArtifactFileBytes } from "./artifact-binary-reader.ts";
import { buildAskAgentPrompt } from "./viewer-reading-helpers.ts";
import css from "./ArtifactPdfView.module.css";

interface LazyPdfEngine {
  readonly openPdf: (
    data: Uint8Array<ArrayBuffer>,
    signal: AbortSignal,
    reportFailure: (error: Error) => void,
  ) => PdfSession;
  readonly renderPdfPage: (
    document: PdfDocument,
    pageNumber: number,
    canvas: HTMLCanvasElement,
    signal: AbortSignal,
    pixelRatio: number,
    renderText?: RenderPdfText,
    onCanvasReady?: (size: PdfPageSize) => void,
  ) => Promise<PdfPageSize>;
  readonly pdfTextRenderer: (host: HTMLDivElement) => RenderPdfText;
  readonly isWorkerFailure: (error: unknown) => boolean;
}

let cachedPdfEnginePromise: Promise<LazyPdfEngine> | null = null;

function loadPdfEngine(): Promise<LazyPdfEngine> {
  if (cachedPdfEnginePromise !== null) return cachedPdfEnginePromise;
  cachedPdfEnginePromise = Promise.all([
    import("@deepseek-ai/dsh-client-ui-sidebar-documentpreview/src/client/pdf/runtime.ts"),
    import("@deepseek-ai/dsh-client-ui-sidebar-documentpreview/src/client/pdf/document.ts"),
    import("@deepseek-ai/dsh-client-ui-sidebar-documentpreview/src/client/pdf/text.ts"),
    import("@deepseek-ai/dsh-client-ui-sidebar-documentpreview/src/client/pdf/errors.ts"),
  ])
    .then(([runtime, doc, text, errors]) => ({
      openPdf: runtime.openPdf,
      renderPdfPage: doc.renderPdfPage,
      pdfTextRenderer: text.pdfTextRenderer,
      isWorkerFailure: (error: unknown) => error instanceof errors.PdfWorkerFailure,
    }))
    .catch((error: unknown) => {
      cachedPdfEnginePromise = null;
      throw error;
    });
  return cachedPdfEnginePromise;
}

export interface ArtifactPdfAskPayload {
  readonly quote?: string | undefined;
  readonly page: number;
}

export interface ArtifactPdfViewLabels {
  readonly loading?: string | undefined;
  readonly loadFailed?: string | undefined;
  readonly passwordProtected?: string | undefined;
  readonly workerFailed?: string | undefined;
  readonly retry?: string | undefined;
  readonly download?: string | undefined;
  readonly openLocal?: string | undefined;
  readonly openLocalTooltip?: string | undefined;
  readonly openedLocal?: string | undefined;
  readonly revealedLocal?: string | undefined;
  readonly openLocalFailed?: string | undefined;
  readonly prevPage?: string | undefined;
  readonly nextPage?: string | undefined;
  readonly pageInputAria?: string | undefined;
  readonly zoomOut?: string | undefined;
  readonly zoomIn?: string | undefined;
  readonly fitWidth?: string | undefined;
  readonly askAgent?: string | undefined;
  readonly selectionActive?: string | undefined;
  readonly renderingPage?: string | undefined;
  readonly pageAria?: ((page: number) => string) | undefined;
  readonly sentToComposer?: string | undefined;
  readonly copiedToClipboard?: string | undefined;
}

export interface ArtifactPdfViewProps {
  readonly bytes?: Uint8Array<ArrayBuffer> | undefined;
  readonly artifactId?: string | undefined;
  readonly title?: string | undefined;
  readonly version?: number | undefined;
  readonly entryPath?: string | undefined;
  readonly fileName?: string | undefined;
  readonly hostId?: string | undefined;
  readonly onAskAgent?: ((payload: ArtifactPdfAskPayload) => void) | undefined;
  readonly onNotify?: ((text: string, tone?: "success") => void) | undefined;
  readonly t?: ArtifactsTranslate | undefined;
  readonly labels?: ArtifactPdfViewLabels | undefined;
}

const DEFAULT_LABELS: Required<ArtifactPdfViewLabels> = {
  loading: "正在加载 PDF 文档…",
  loadFailed: "PDF 渲染失败，可重试或直接下载原文件查看。",
  passwordProtected: "该 PDF 受密码保护，暂不支持离线预览。",
  workerFailed: "PDF 渲染引擎启动失败，请重试或下载原文件。",
  retry: "重试",
  download: "下载原文件",
  openLocal: "本地打开",
  openLocalTooltip: "用系统默认应用打开",
  openedLocal: "已用默认应用打开",
  revealedLocal: "已在文件夹中显示",
  openLocalFailed: "本机打开失败",
  prevPage: "上一页",
  nextPage: "下一页",
  pageInputAria: "跳转到指定页码",
  zoomOut: "缩小",
  zoomIn: "放大",
  fitWidth: "适合宽度",
  askAgent: "问智能体",
  selectionActive: "已选文本",
  renderingPage: "正在渲染页面…",
  pageAria: (page: number) => `第 ${String(page)} 页`,
  sentToComposer: "已填入当前对话输入框",
  copiedToClipboard: "已复制引用内容",
};

const ZOOM_MIN = 0.5;
const ZOOM_MAX = 2.5;
const ZOOM_STEP = 0.25;
const DEFAULT_PAGE_CSS_WIDTH = 794; // A4 at 96 DPI
const HORIZONTAL_STAGE_INSET = 48;

type ZoomMode = { readonly kind: "fit-width" } | { readonly kind: "fixed"; readonly scale: number };

function clampZoom(value: number): number {
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(value * 100) / 100));
}

function resolveDownloadName(fileName?: string, entryPath?: string, title?: string): string {
  const candidate =
    fileName?.trim() ||
    entryPath?.split("/").pop()?.trim() ||
    (title?.trim() ? `${title.trim()}.pdf` : "document.pdf");
  return candidate.toLowerCase().endsWith(".pdf") ? candidate : `${candidate}.pdf`;
}

function formatPdfError(
  error: unknown,
  engine: LazyPdfEngine | null,
  labels: Required<ArtifactPdfViewLabels>,
): string {
  if (engine?.isWorkerFailure(error)) return labels.workerFailed;
  if (error instanceof Error && error.name === "PasswordException") {
    return labels.passwordProtected;
  }
  return error instanceof Error && error.message.trim().length > 0
    ? `${labels.loadFailed} (${error.message.trim()})`
    : labels.loadFailed;
}

function reclaimCanvas(node: HTMLCanvasElement | null): void {
  if (node === null) return;
  if (node.width !== 0) node.width = 0;
  if (node.height !== 0) node.height = 0;
}

interface PdfPageItemProps {
  readonly engine: LazyPdfEngine;
  readonly document: PdfDocument;
  readonly page: number;
  readonly initiallyVisible: boolean;
  readonly targetWidth: number;
  readonly intrinsicWidth: number;
  readonly signal: AbortSignal;
  readonly scrollRoot: HTMLDivElement | null;
  readonly onBecomeActive: (page: number) => void;
  readonly onIntrinsicWidth: ((width: number) => void) | undefined;
  readonly labels: Required<ArtifactPdfViewLabels>;
}

function PdfPageItem({
  engine,
  document,
  page,
  initiallyVisible,
  targetWidth,
  intrinsicWidth,
  signal,
  scrollRoot,
  onBecomeActive,
  onIntrinsicWidth,
  labels,
}: PdfPageItemProps): ReactNode {
  const slotRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const textHostRef = useRef<HTMLDivElement | null>(null);
  const renderedZoomRef = useRef<number | undefined>(undefined);
  const pendingRenderRef = useRef<Promise<void>>(Promise.resolve());
  const textTaskRef = useRef<ReturnType<RenderPdfText> | undefined>(undefined);

  const [inRange, setInRange] = useState(initiallyVisible);
  const [pageSize, setPageSize] = useState<PdfPageSize | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);

  const baseWidth = pageSize?.width ?? intrinsicWidth;
  const effectiveZoom = Math.max(0.25, targetWidth / Math.max(1, baseWidth));

  // Lazy mount/unmount canvas backing store within ~1.2 viewport heights of visible region.
  useEffect(() => {
    const node = slotRef.current;
    if (node === null) return;
    if (typeof IntersectionObserver === "undefined") {
      setInRange(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries.at(-1);
        if (latest === undefined) return;
        setInRange(latest.isIntersecting);
      },
      { root: scrollRoot, rootMargin: "120% 0px" },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, [scrollRoot]);

  // Track which page currently occupies the center band of the scroll viewport.
  useEffect(() => {
    const node = slotRef.current;
    if (node === null || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const latest = entries.at(-1);
        if (latest !== undefined && latest.isIntersecting) {
          onBecomeActive(page);
        }
      },
      { root: scrollRoot, rootMargin: "-42% 0px -42% 0px", threshold: 0 },
    );
    observer.observe(node);
    return () => {
      observer.disconnect();
    };
  }, [onBecomeActive, page, scrollRoot]);

  useEffect(() => {
    const canvas = canvasRef.current;
    return () => {
      textTaskRef.current?.cancel();
      textTaskRef.current = undefined;
      reclaimCanvas(canvas);
      renderedZoomRef.current = undefined;
    };
  }, [document, page]);

  useEffect(() => {
    if (!inRange) {
      reclaimCanvas(canvasRef.current);
      renderedZoomRef.current = undefined;
      return;
    }
    const canvas = canvasRef.current;
    if (canvas === null) return;

    const quantizedZoom = Math.round(effectiveZoom * 20) / 20;
    if (renderedZoomRef.current === quantizedZoom && error === null) return;

    setError(null);
    const lifetime = new AbortController();
    const renderSignal = AbortSignal.any([lifetime.signal, signal]);
    let nextTextTask: ReturnType<RenderPdfText> | undefined;

    pendingRenderRef.current = pendingRenderRef.current
      .then(async () => {
        renderSignal.throwIfAborted();
        const buffer = canvas.ownerDocument.createElement("canvas");
        try {
          const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;
          await engine.renderPdfPage(
            document,
            page,
            buffer,
            renderSignal,
            dpr * quantizedZoom,
            textTaskRef.current === undefined && textHostRef.current !== null
              ? (pdfPage, viewport) => {
                  nextTextTask = engine.pdfTextRenderer(textHostRef.current!)(pdfPage, viewport);
                  return nextTextTask;
                }
              : undefined,
            (size) => {
              renderSignal.throwIfAborted();
              const ctx = canvas.getContext("2d");
              if (ctx === null) throw new Error("PDF canvas has no 2D context");
              canvas.width = buffer.width;
              canvas.height = buffer.height;
              ctx.drawImage(buffer, 0, 0);
              setPageSize((prev) =>
                prev !== null && prev.width === size.width && prev.height === size.height
                  ? prev
                  : size,
              );
              onIntrinsicWidth?.(size.width);
              setReady(true);
            },
          );
          renderSignal.throwIfAborted();
          textTaskRef.current ??= nextTextTask;
          nextTextTask = undefined;
          renderedZoomRef.current = quantizedZoom;
        } finally {
          buffer.width = 0;
          buffer.height = 0;
          nextTextTask?.cancel();
        }
      })
      .catch((err: unknown) => {
        if (!renderSignal.aborted) setError(err);
      });

    return () => {
      lifetime.abort();
      nextTextTask?.cancel();
    };
  }, [attempt, document, effectiveZoom, engine, error, inRange, onIntrinsicWidth, page, signal]);

  const aspectRatio =
    pageSize !== null ? `${String(pageSize.width)} / ${String(pageSize.height)}` : "210 / 297";

  const surfaceStyle: CSSProperties = {
    width: `${Math.round(targetWidth)}px`,
    aspectRatio,
  };

  const placeholderStyle = {
    "--pdf-slot-width": `${Math.round(targetWidth)}px`,
  } as CSSProperties;

  return (
    <div ref={slotRef} className={css.pageSlot} data-pdf-page={page}>
      {error !== null ? (
        <div className={css.pageError} role="alert">
          <span>{formatPdfError(error, engine, labels)}</span>
          <Button
            variant="outline"
            size="sm"
            icon={<UiIcon icon={RefreshIcon} size={13} />}
            onClick={() => setAttempt((prev) => prev + 1)}
          >
            {labels.retry}
          </Button>
        </div>
      ) : (
        <>
          {!ready && (
            <div
              className={css.pagePlaceholder}
              style={placeholderStyle}
              role="status"
              aria-label={inRange ? labels.renderingPage : undefined}
            />
          )}
          <div className={css.pageSurface} style={surfaceStyle} hidden={!ready}>
            <canvas
              ref={canvasRef}
              className={css.pageCanvas}
              role="img"
              aria-label={labels.pageAria(page)}
            />
            <div ref={textHostRef} className={css.textOverlay} data-pdf-text-layer={page} />
          </div>
        </>
      )}
    </div>
  );
}

export function ArtifactPdfView({
  bytes: externalBytes,
  artifactId,
  title,
  version,
  entryPath,
  fileName,
  hostId,
  onAskAgent,
  onNotify,
  t,
  labels: customLabels,
}: ArtifactPdfViewProps): ReactNode {
  const labels = useMemo<Required<ArtifactPdfViewLabels>>(() => {
    const isZh = t !== undefined ? /[\u4e00-\u9fff]/u.test(t("action.openLocal")) : true;
    return {
      ...DEFAULT_LABELS,
      ...(t !== undefined
        ? {
            download: t("action.downloadOriginal"),
            openLocal: t("action.openLocal"),
            openLocalTooltip: isZh ? "用系统默认应用打开" : "Open with default app",
            openedLocal: t("toast.openedLocal"),
            revealedLocal: t("toast.revealedLocal"),
            openLocalFailed: t("toast.openLocalFailed"),
          }
        : {}),
      ...customLabels,
    };
  }, [customLabels, t]);
  const canOpenLocal = Boolean(artifactId) && canOpenArtifactLocally(hostId);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const scrollportRef = useRef<HTMLDivElement | null>(null);
  const lifetimeRef = useRef<AbortController | null>(null);
  if (lifetimeRef.current === null) {
    lifetimeRef.current = new AbortController();
  }
  useEffect(
    () => () => {
      lifetimeRef.current?.abort();
    },
    [],
  );

  const [fetchedBytes, setFetchedBytes] = useState<Uint8Array<ArrayBuffer> | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const [engine, setEngine] = useState<LazyPdfEngine | null>(null);
  const [pdfDoc, setPdfDoc] = useState<PdfDocument | null>(null);
  const [pdfError, setPdfError] = useState<unknown>(null);
  const [openingPdf, setOpeningPdf] = useState(false);

  const [containerWidth, setContainerWidth] = useState(820);
  const [intrinsicWidth, setIntrinsicWidth] = useState(DEFAULT_PAGE_CSS_WIDTH);
  const [zoomMode, setZoomMode] = useState<ZoomMode>({ kind: "fit-width" });
  const [currentPage, setCurrentPage] = useState(1);
  const [pageInputValue, setPageInputValue] = useState("1");
  const [selectedQuote, setSelectedQuote] = useState<{
    readonly text: string;
    readonly page: number;
  } | null>(null);

  const activeBytes = externalBytes ?? fetchedBytes;
  const downloadFileName = resolveDownloadName(fileName, entryPath, title);

  // Auto-fetch binary PDF bytes when `bytes` is not passed directly.
  useEffect(() => {
    if (externalBytes !== undefined) {
      setFetchedBytes(null);
      setFetchError(null);
      setFetching(false);
      return;
    }
    if (!artifactId) {
      setFetchedBytes(null);
      setFetchError(labels.loadFailed);
      setFetching(false);
      return;
    }

    const controller = new AbortController();
    setFetching(true);
    setFetchError(null);
    void readArtifactFileBytes(artifactId, {
      version,
      path: entryPath,
      hostId,
      signal: controller.signal,
    })
      .then((res) => {
        if (controller.signal.aborted) return;
        setFetchedBytes(res.bytes);
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        setFetchedBytes(null);
        setFetchError(error instanceof Error ? error.message : labels.loadFailed);
      })
      .finally(() => {
        if (!controller.signal.aborted) setFetching(false);
      });

    return () => {
      controller.abort();
    };
  }, [artifactId, attempt, entryPath, externalBytes, hostId, labels.loadFailed, version]);

  // Lazy-load PDF.js engine and open PDF document in its dedicated module Worker.
  useEffect(() => {
    if (activeBytes === null || activeBytes === undefined) {
      setPdfDoc(null);
      setPdfError(null);
      setOpeningPdf(false);
      return;
    }

    const controller = new AbortController();
    let session: PdfSession | null = null;
    setOpeningPdf(true);
    setPdfDoc(null);
    setPdfError(null);
    setCurrentPage(1);
    setPageInputValue("1");

    void loadPdfEngine()
      .then(async (loadedEngine) => {
        if (controller.signal.aborted) return;
        setEngine(loadedEngine);
        session = loadedEngine.openPdf(activeBytes, controller.signal, (workerErr) => {
          if (!controller.signal.aborted) {
            setPdfError(workerErr);
            setOpeningPdf(false);
          }
        });
        const doc = await session.document;
        if (controller.signal.aborted) return;
        setPdfDoc(doc);
        if (doc.numPages >= 1) {
          try {
            const firstPage = await doc.getPage(1);
            try {
              if (!controller.signal.aborted) {
                const viewport = firstPage.getViewport({ scale: 96 / 72 });
                setIntrinsicWidth(viewport.width);
              }
            } finally {
              firstPage.cleanup();
            }
          } catch {
            // Individual page render handles page-level errors.
          }
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          setPdfError(error);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setOpeningPdf(false);
        }
      });

    return () => {
      controller.abort();
      if (session !== null) {
        void session.dispose();
      }
    };
  }, [activeBytes, attempt]);

  // Observe scroll viewport width for fit-width sizing.
  useEffect(() => {
    const el = scrollportRef.current;
    if (el === null) return;
    const update = (): void => {
      const w = el.clientWidth;
      if (w > 0) setContainerWidth(w);
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => {
      observer.disconnect();
    };
  }, [pdfDoc]);

  // Track text selection inside PDF text layers to power contextual Ask Agent.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const handleSelectionChange = (): void => {
      const root = stageRef.current;
      const selection = document.getSelection();
      if (root === null || selection === null || selection.isCollapsed) {
        setSelectedQuote(null);
        return;
      }
      const anchorNode = selection.anchorNode;
      if (anchorNode === null || !root.contains(anchorNode)) {
        setSelectedQuote(null);
        return;
      }
      const text = selection.toString().replace(/\s+/gu, " ").trim();
      if (text.length === 0) {
        setSelectedQuote(null);
        return;
      }
      const anchorEl = anchorNode instanceof Element ? anchorNode : anchorNode.parentElement;
      const pageHost = anchorEl?.closest<HTMLElement>("[data-pdf-page]");
      const parsedPage = Number.parseInt(pageHost?.dataset.pdfPage ?? "", 10);
      setSelectedQuote({
        text: text.slice(0, 600),
        page: Number.isInteger(parsedPage) && parsedPage >= 1 ? parsedPage : currentPage,
      });
    };
    document.addEventListener("selectionchange", handleSelectionChange);
    return () => {
      document.removeEventListener("selectionchange", handleSelectionChange);
    };
  }, [currentPage]);

  const numPages = pdfDoc?.numPages ?? 0;

  const handleBecomeActive = useCallback((page: number) => {
    setCurrentPage(page);
    setPageInputValue(String(page));
  }, []);

  const jumpToPage = useCallback(
    (target: number) => {
      if (numPages < 1) return;
      const clamped = Math.max(1, Math.min(numPages, Math.floor(target)));
      setCurrentPage(clamped);
      setPageInputValue(String(clamped));
      const slot = scrollportRef.current?.querySelector<HTMLElement>(
        `[data-pdf-page="${String(clamped)}"]`,
      );
      slot?.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    [numPages],
  );

  const commitPageInput = useCallback(() => {
    const parsed = Number.parseInt(pageInputValue.trim(), 10);
    if (Number.isFinite(parsed)) {
      jumpToPage(parsed);
    } else {
      setPageInputValue(String(currentPage));
    }
  }, [currentPage, jumpToPage, pageInputValue]);

  const fitWidthTarget = Math.max(240, containerWidth - HORIZONTAL_STAGE_INSET);
  const currentScale =
    zoomMode.kind === "fit-width" ? fitWidthTarget / Math.max(1, intrinsicWidth) : zoomMode.scale;
  const targetPageWidth =
    zoomMode.kind === "fit-width" ? fitWidthTarget : Math.max(240, intrinsicWidth * zoomMode.scale);
  const zoomPercent = Math.round(currentScale * 100);

  const handleStepZoom = useCallback(
    (direction: -1 | 1) => {
      const next = clampZoom(currentScale + direction * ZOOM_STEP);
      setZoomMode({ kind: "fixed", scale: next });
    },
    [currentScale],
  );

  const handleDownload = useCallback(() => {
    if (activeBytes === null || activeBytes === undefined) return;
    downloadArtifactBytes(activeBytes, downloadFileName, "application/pdf");
  }, [activeBytes, downloadFileName]);

  const handleOpenLocal = useCallback(() => {
    if (!artifactId) {
      handleDownload();
      return;
    }
    void triggerArtifactLocalOpen({
      artifactId,
      version,
      path: entryPath,
      mode: "open",
      hostId,
      onFallbackDownload: handleDownload,
      onNotify,
      labels: {
        openedLocal: labels.openedLocal,
        revealedLocal: labels.revealedLocal,
        openLocalFailed: labels.openLocalFailed,
      },
    });
  }, [
    artifactId,
    entryPath,
    handleDownload,
    hostId,
    labels.openLocalFailed,
    labels.openedLocal,
    labels.revealedLocal,
    onNotify,
    version,
  ]);

  const handleAskAgentClick = useCallback(() => {
    const page = selectedQuote?.page ?? currentPage;
    const quote = selectedQuote?.text;
    if (onAskAgent !== undefined) {
      onAskAgent({ quote, page });
      return;
    }
    const instruction = quote
      ? `请结合第 ${String(page)} 页选中的这段内容解答或说明：\n> ${quote}`
      : `请帮我总结或解答这份 PDF（当前第 ${String(page)} 页）。`;
    const prompt = artifactId
      ? buildAskAgentPrompt({
          artifactId,
          title: title ?? downloadFileName,
          version: version ?? 1,
          instruction,
        })
      : instruction;
    const inserted = artifactsStore.insertTextIntoActiveComposer(prompt);
    if (inserted) {
      onNotify?.(labels.sentToComposer, "success");
      return;
    }
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(prompt).then(
        () => onNotify?.(labels.copiedToClipboard, "success"),
        () => undefined,
      );
    }
  }, [
    artifactId,
    currentPage,
    downloadFileName,
    labels.copiedToClipboard,
    labels.sentToComposer,
    onAskAgent,
    onNotify,
    selectedQuote,
    title,
    version,
  ]);

  const hasError = fetchError !== null || pdfError !== null;
  const isLoading =
    !hasError && (fetching || openingPdf || (activeBytes !== null && pdfDoc === null));

  const showEmbeddedAskPill =
    onAskAgent === undefined &&
    selectedQuote === null &&
    artifactId !== undefined &&
    t !== undefined &&
    onNotify !== undefined;

  return (
    <div ref={stageRef} className={css.stage} data-artifact-pdf-view="">
      {isLoading ? (
        <div className={css.loadingWrap} role="status" aria-live="polite">
          <div className={css.loadingCard}>
            <span className={css.loadingLabel}>{labels.loading}</span>
            <Skeleton height={22} />
            <Skeleton height={16} />
            <Skeleton height={340} />
          </div>
        </div>
      ) : hasError ? (
        <div className={css.stateBox} role="alert">
          <span className={css.stateIcon} aria-hidden="true">
            <UiIcon icon={Pdf01Icon} size={22} />
          </span>
          <p className={css.stateTitle}>{fetchError ?? formatPdfError(pdfError, engine, labels)}</p>
          <div className={css.stateActions}>
            <Button
              variant="outline"
              size="sm"
              icon={<UiIcon icon={RefreshIcon} size={14} />}
              onClick={() => setAttempt((prev) => prev + 1)}
            >
              {labels.retry}
            </Button>
            {activeBytes !== null && activeBytes !== undefined && (
              <Button
                variant="tinted"
                size="sm"
                icon={<UiIcon icon={Download01Icon} size={14} />}
                onClick={handleDownload}
              >
                {labels.download}
              </Button>
            )}
          </div>
        </div>
      ) : pdfDoc !== null && engine !== null ? (
        <>
          <div ref={scrollportRef} className={css.scrollport}>
            <div className={css.pagesColumn}>
              {Array.from({ length: numPages }, (_, index) => (
                <PdfPageItem
                  key={`${String(index + 1)}:${String(attempt)}`}
                  engine={engine}
                  document={pdfDoc}
                  page={index + 1}
                  initiallyVisible={index < 2}
                  targetWidth={targetPageWidth}
                  intrinsicWidth={intrinsicWidth}
                  signal={lifetimeRef.current!.signal}
                  scrollRoot={scrollportRef.current}
                  onBecomeActive={handleBecomeActive}
                  onIntrinsicWidth={index === 0 ? setIntrinsicWidth : undefined}
                  labels={labels}
                />
              ))}
            </div>
          </div>

          <div className={css.floatingPill} role="toolbar" aria-label="PDF controls">
            <button
              type="button"
              className={css.pillBtn}
              disabled={currentPage <= 1}
              aria-label={labels.prevPage}
              title={labels.prevPage}
              onClick={() => jumpToPage(currentPage - 1)}
            >
              <UiIcon icon={ArrowLeft01Icon} size={14} />
            </button>

            <div className={css.pageJump}>
              <input
                type="text"
                inputMode="numeric"
                className={css.pageInput}
                value={pageInputValue}
                aria-label={labels.pageInputAria}
                onChange={(event) => setPageInputValue(event.currentTarget.value)}
                onBlur={commitPageInput}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitPageInput();
                  }
                }}
              />
              <span className={css.pageTotal}>/ {numPages}</span>
            </div>

            <button
              type="button"
              className={css.pillBtn}
              disabled={currentPage >= numPages}
              aria-label={labels.nextPage}
              title={labels.nextPage}
              onClick={() => jumpToPage(currentPage + 1)}
            >
              <UiIcon icon={ArrowRight01Icon} size={14} />
            </button>

            <span className={css.pillDivider} aria-hidden="true" />

            <button
              type="button"
              className={css.pillBtn}
              disabled={currentScale <= ZOOM_MIN + 0.01}
              aria-label={labels.zoomOut}
              title={labels.zoomOut}
              onClick={() => handleStepZoom(-1)}
            >
              <UiIcon icon={Remove01Icon} size={14} />
            </button>

            <button
              type="button"
              className={clsx(css.pillBtn, css.zoomValue)}
              onClick={() => setZoomMode({ kind: "fixed", scale: 1 })}
              title="100%"
            >
              {zoomPercent}%
            </button>

            <button
              type="button"
              className={css.pillBtn}
              disabled={currentScale >= ZOOM_MAX - 0.01}
              aria-label={labels.zoomIn}
              title={labels.zoomIn}
              onClick={() => handleStepZoom(1)}
            >
              <UiIcon icon={Add01Icon} size={14} />
            </button>

            <button
              type="button"
              className={clsx(css.pillBtn, zoomMode.kind === "fit-width" && css.pillBtnActive)}
              aria-pressed={zoomMode.kind === "fit-width"}
              title={labels.fitWidth}
              onClick={() => setZoomMode({ kind: "fit-width" })}
            >
              <UiIcon icon={ArrowExpand01Icon} size={13} />
              <span>{labels.fitWidth}</span>
            </button>

            <span className={css.pillDivider} aria-hidden="true" />

            {canOpenLocal ? (
              <Tooltip label={labels.openLocalTooltip}>
                <button
                  type="button"
                  className={css.pillBtn}
                  aria-label={labels.openLocal}
                  onClick={handleOpenLocal}
                >
                  <UiIcon icon={LinkSquare02Icon} size={14} />
                  <span>{labels.openLocal}</span>
                </button>
              </Tooltip>
            ) : (
              <button
                type="button"
                className={css.pillBtn}
                title={labels.download}
                aria-label={labels.download}
                onClick={handleDownload}
              >
                <UiIcon icon={Download01Icon} size={14} />
                <span>{labels.download}</span>
              </button>
            )}

            {showEmbeddedAskPill ? (
              <ArtifactAskAgentPill
                artifactId={artifactId}
                title={title ?? downloadFileName}
                version={version ?? 1}
                variant="dock"
                onNotify={onNotify}
                t={t}
              />
            ) : (
              <button
                type="button"
                className={clsx(
                  css.pillBtn,
                  css.pillAskBtn,
                  selectedQuote !== null && css.pillBtnActive,
                )}
                onClick={handleAskAgentClick}
              >
                <span className={css.pillAskIcon} aria-hidden="true">
                  <UiIcon icon={SparklesIcon} size={13} />
                </span>
                <span>{labels.askAgent}</span>
                {selectedQuote !== null && (
                  <span className={css.pillSelectionBadge}>{labels.selectionActive}</span>
                )}
              </button>
            )}
          </div>
        </>
      ) : null}
    </div>
  );
}
