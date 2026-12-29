/**
 * Lazy-loaded unified high-clarity image reader + precision inline annotator overlay
 * mounted inside ImageLightbox / GroupImageLightbox.
 *
 * Reader capabilities:
 * - Smart initial framing (auto-stretch small images up to 3x, fit-width top-align long images)
 * - Cursor-anchored smooth wheel zoom, Shift+Wheel pan, double-click smart zoom, multi-touch pinch
 * - Top floating frosted-pill Zoom HUD (-, %, +, Fit, 1:1, Width, original W×H dimensions)
 * - Hold Space or middle-drag to pan seamlessly while using any annotation tool
 *
 * Annotation capabilities:
 * - Full-viewport high-DPI vector canvas synced in lockstep with the transformed stage image
 * - Rect, ellipse, arrow, pen, highlighter, text, numbered step badges, mosaic redaction
 * - Undo/redo, copy/save PNG, and one-click insert/replace back into the active composer
 */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import {
  ANNOTATION_COLORS,
  ANNOTATION_SIZE_PRESETS,
  buildAnnotatedFilename,
  layoutTextAnnotation,
  renderAnnotationItem,
  resolveImageAnnotatorLabels,
  scaleAnnotationItem,
  type AnnotationItem,
  type AnnotationPoint,
  type AnnotationSizeKey,
  type AnnotationTool,
  type ImageAnnotatorLabels,
} from "./image-annotator-core.ts";
import {
  copyPngPromiseToClipboard,
  downloadPngBlob,
  exportCompositePng,
  markPreOptimizedImageFile,
  probeImagePixelReadable,
  readImagePixels,
  type AnnotatorExportProfile,
} from "./image-annotator-export.ts";
import {
  clamp,
  clampPan,
  computeActualTarget,
  computeFitTarget,
  computeFitWidthTarget,
  computeInitialViewport,
  computeStageBounds,
  computeWheelZoom,
  computeZoomLimits,
  detectZoomPreset,
  getImageVisualRect,
  normalizeWheelDelta,
  stepZoom,
  zoomAtAnchor,
  type StageBounds,
  type ViewportState,
  type VisualRect,
  type ZoomPreset,
} from "./image-viewport-math.ts";
import { ImageAnnotatorToolbar } from "./ImageAnnotatorToolbar.tsx";
import { ImageReaderZoomHud } from "./ImageReaderZoomHud.tsx";
import { useImageAnnotatorPointer, type TextDraftState } from "./useImageAnnotatorPointer.ts";
import { useImageAnnotatorShortcuts } from "./useImageAnnotatorShortcuts.ts";
import { observeComposition } from "./keyboard-composition.ts";
import css from "./ImageAnnotator.module.css";

interface ZoomHudSnapshot {
  readonly zoomPercent: number;
  readonly atMinZoom: boolean;
  readonly atMaxZoom: boolean;
  readonly preset: ZoomPreset;
  readonly naturalWidth: number;
  readonly naturalHeight: number;
}

export interface ImageAnnotatorProps {
  /** Image element being previewed inside the lightbox. */
  readonly imageRef: RefObject<HTMLImageElement | null>;
  /** Lightbox dialog root element (used for layout sync, wheel capture, and backdrop guards). */
  readonly dialogRef: RefObject<HTMLElement | null>;
  /** Original image source URL. */
  readonly src: string;
  /** Suggested base filename when exporting an annotated PNG. */
  readonly fileName?: string | undefined;
  /** Optional localized toolbar and status strings. */
  readonly labels?: Partial<ImageAnnotatorLabels> | undefined;
  /** True when the enclosing lightbox offers multi-image gallery navigation. */
  readonly hasNavigation?: boolean | undefined;
  /** Insert the exported PNG file into the active composer. Return false to fall back to clipboard. */
  readonly onInsert?: ((file: File) => boolean | void | Promise<boolean | void>) | undefined;
  /** Replace the currently previewed staged composer image with the exported PNG file. */
  readonly onReplace?: ((file: File) => boolean | void | Promise<boolean | void>) | undefined;
  /** Optional async hook resolving the full-resolution original URL if a thumbnail upgrade is in flight. */
  readonly ensureOriginalReady?: (() => Promise<string | null>) | undefined;
  /** Dismiss the enclosing lightbox. */
  readonly onClose: () => void;
  /** Notify the enclosing lightbox when the annotator owns active canvas gestures (tool !== "view"). */
  readonly onActiveToolChange?: ((tool: AnnotationTool) => void) | undefined;
  /** Notify the enclosing lightbox while an export/replace commit is in flight so slide navigation locks. */
  readonly onCommittingChange?: ((committing: boolean) => void) | undefined;
}

/** Unified high-clarity image reader + floating annotation dock. */
export default function ImageAnnotator({
  imageRef,
  dialogRef,
  src,
  fileName,
  labels: partialLabels,
  hasNavigation = false,
  onInsert,
  onReplace,
  ensureOriginalReady,
  onClose,
  onActiveToolChange,
  onCommittingChange,
}: ImageAnnotatorProps): ReactNode {
  const labels = useMemo(() => resolveImageAnnotatorLabels(partialLabels), [partialLabels]);
  const popoverId = useId();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const zoomHudRef = useRef<HTMLDivElement | null>(null);
  const dockWrapRef = useRef<HTMLDivElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const styleTriggerRef = useRef<HTMLButtonElement | null>(null);
  const textEditorRef = useRef<HTMLTextAreaElement | null>(null);

  const [tool, setTool] = useState<AnnotationTool>("view");
  const [color, setColor] = useState<string>(ANNOTATION_COLORS[0]);
  const [sizeKey, setSizeKey] = useState<AnnotationSizeKey>("m");
  const [styleOpen, setStyleOpen] = useState(false);
  const [items, setItems] = useState<readonly AnnotationItem[]>([]);
  const [redoStack, setRedoStack] = useState<readonly AnnotationItem[]>([]);
  const [textDraft, setTextDraft] = useState<TextDraftState | null>(null);
  const [textValue, setTextValue] = useState("");
  const [statusMessage, setStatusMessage] = useState<string>("");
  const [statusShowCopyAction, setStatusShowCopyAction] = useState<boolean>(false);
  const [committing, setCommitting] = useState<boolean>(false);
  const [mosaicAvailable, setMosaicAvailable] = useState<boolean>(true);
  const [hudState, setHudState] = useState<ZoomHudSnapshot>({
    zoomPercent: 100,
    atMinZoom: false,
    atMaxZoom: false,
    preset: "fit",
    naturalWidth: 0,
    naturalHeight: 0,
  });

  const itemsRef = useRef<readonly AnnotationItem[]>(items);
  const redoRef = useRef<readonly AnnotationItem[]>(redoStack);
  const toolRef = useRef<AnnotationTool>(tool);
  const colorRef = useRef<string>(color);
  const sizeKeyRef = useRef<AnnotationSizeKey>(sizeKey);
  const textDraftRef = useRef<TextDraftState | null>(textDraft);
  const textValueRef = useRef<string>(textValue);
  const styleOpenRef = useRef<boolean>(styleOpen);
  const mosaicAvailableRef = useRef<boolean>(mosaicAvailable);

  useLayoutEffect(() => {
    itemsRef.current = items;
    redoRef.current = redoStack;
    toolRef.current = tool;
    colorRef.current = color;
    sizeKeyRef.current = sizeKey;
    textDraftRef.current = textDraft;
    textValueRef.current = textValue;
    styleOpenRef.current = styleOpen;
    mosaicAvailableRef.current = mosaicAvailable;
  }, [items, redoStack, tool, color, sizeKey, textDraft, textValue, styleOpen, mosaicAvailable]);

  const activeDraftRef = useRef<AnnotationItem | null>(null);
  const dragStartRef = useRef<AnnotationPoint | null>(null);
  const drawingPointerIdRef = useRef<number | null>(null);
  const lastDrawEndAtRef = useRef<number>(0);
  const sourceImageDataRef = useRef<ImageData | null>(null);
  const sourceSnapshotKeyRef = useRef<string>("");
  const readableSourceImgRef = useRef<{
    readonly key: string;
    readonly img: HTMLImageElement;
  } | null>(null);
  const mosaicProbeKeyRef = useRef<string>("");
  const naturalSizeRef = useRef<{ width: number; height: number }>({ width: 0, height: 0 });
  const viewportRef = useRef<ViewportState>({ zoom: 1, panX: 0, panY: 0 });
  const viewportReadyRef = useRef<boolean>(false);
  const animRafRef = useRef<number>(0);
  const lastStageRef = useRef<StageBounds>(
    computeStageBounds(window.innerWidth, window.innerHeight),
  );
  const dockBottomInsetRef = useRef<number | undefined>(undefined);
  const windowTopInsetRef = useRef<number>(0);
  const spacePressedRef = useRef<boolean>(false);
  const statusTimerRef = useRef<number | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const imeGuardCacheRef = useRef<WeakMap<globalThis.KeyboardEvent, boolean>>(new WeakMap());
  const committingRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const updateCursorRef = useRef<(clientX?: number, clientY?: number) => void>(() => undefined);

  const activeSizePreset = useMemo(
    () =>
      ANNOTATION_SIZE_PRESETS.find((preset) => preset.key === sizeKey) ??
      ANNOTATION_SIZE_PRESETS[1]!,
    [sizeKey],
  );

  const isImeGuarded = useCallback((nativeEvent: globalThis.KeyboardEvent): boolean => {
    const cached = imeGuardCacheRef.current.get(nativeEvent);
    if (cached !== undefined) return cached;
    const guarded = compositionRef.current?.guards(nativeEvent) ?? nativeEvent.isComposing;
    imeGuardCacheRef.current.set(nativeEvent, guarded);
    return guarded;
  }, []);

  const announceStatus = useCallback(
    (
      message: string,
      options?: { readonly showCopyAction?: boolean; readonly holdMs?: number },
    ) => {
      if (!mountedRef.current) return;
      setStatusMessage(message);
      setStatusShowCopyAction(options?.showCopyAction === true);
      if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
      statusTimerRef.current = window.setTimeout(() => {
        if (mountedRef.current) {
          setStatusMessage("");
          setStatusShowCopyAction(false);
        }
        statusTimerRef.current = null;
      }, options?.holdMs ?? 2200);
    },
    [],
  );

  const getStage = useCallback(
    () =>
      computeStageBounds(
        window.innerWidth,
        window.innerHeight,
        dockBottomInsetRef.current,
        windowTopInsetRef.current,
      ),
    [],
  );

  const cancelViewportAnim = useCallback(() => {
    if (animRafRef.current !== 0) {
      window.cancelAnimationFrame(animRafRef.current);
      animRafRef.current = 0;
    }
  }, []);

  const getCurrentImageRect = useCallback((): VisualRect => {
    const img = imageRef.current;
    const { width: natW, height: natH } = naturalSizeRef.current;
    if (viewportReadyRef.current && natW > 0 && natH > 0) {
      const { zoom, panX, panY } = viewportRef.current;
      return getImageVisualRect(zoom, panX, panY, natW, natH, getStage());
    }
    const r = img?.getBoundingClientRect();
    if (r !== undefined) {
      return {
        left: r.left,
        top: r.top,
        width: r.width,
        height: r.height,
        right: r.right,
        bottom: r.bottom,
      };
    }
    return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  }, [getStage, imageRef]);

  useEffect(() => {
    mountedRef.current = true;
    const composition = observeComposition(document);
    compositionRef.current = composition;
    return () => {
      mountedRef.current = false;
      cancelViewportAnim();
      composition.dispose();
      compositionRef.current = null;
      if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
    };
  }, [cancelViewportAnim]);

  useEffect(() => {
    onActiveToolChange?.(tool);
    updateCursorRef.current();
  }, [onActiveToolChange, tool]);

  const ensureSourceSnapshot = useCallback((): ImageData | null => {
    const img = imageRef.current;
    if (img === null || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
      return null;
    }
    const key = `${img.currentSrc || img.src}:${img.naturalWidth}x${img.naturalHeight}`;
    if (sourceImageDataRef.current !== null && sourceSnapshotKeyRef.current === key) {
      return sourceImageDataRef.current;
    }
    const sourceImg =
      readableSourceImgRef.current?.key === key ? readableSourceImgRef.current.img : img;
    const data = readImagePixels(sourceImg, img.naturalWidth, img.naturalHeight);
    if (data !== null) {
      sourceImageDataRef.current = data;
      sourceSnapshotKeyRef.current = key;
      readableSourceImgRef.current = { key, img: sourceImg };
      return data;
    }
    sourceImageDataRef.current = null;
    return null;
  }, [imageRef]);

  const probePixelReadability = useCallback(() => {
    const img = imageRef.current;
    if (img === null || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
      return;
    }
    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    const candidateSrc = img.currentSrc || src;
    const key = `${candidateSrc}:${natW}x${natH}`;
    if (mosaicProbeKeyRef.current === key) return;
    mosaicProbeKeyRef.current = key;

    if (probeImagePixelReadable(img)) {
      readableSourceImgRef.current = { key, img };
      if (mountedRef.current) setMosaicAvailable(true);
      return;
    }

    if (/^(?:data|blob):/iu.test(candidateSrc)) {
      if (mountedRef.current) {
        setMosaicAvailable(false);
        if (toolRef.current === "mosaic") setTool("view");
      }
      return;
    }

    if (mountedRef.current) {
      setMosaicAvailable(false);
      if (toolRef.current === "mosaic") setTool("view");
    }

    const reloaded = new Image();
    reloaded.crossOrigin = "anonymous";
    reloaded.onload = () => {
      if (!mountedRef.current || mosaicProbeKeyRef.current !== key) return;
      if (probeImagePixelReadable(reloaded)) {
        readableSourceImgRef.current = { key, img: reloaded };
        setMosaicAvailable(true);
      } else {
        setMosaicAvailable(false);
      }
    };
    reloaded.onerror = () => {
      if (!mountedRef.current || mosaicProbeKeyRef.current !== key) return;
      setMosaicAvailable(false);
    };
    reloaded.src = candidateSrc;
  }, [imageRef, src]);

  const updateZoomHudState = useCallback(() => {
    if (!mountedRef.current) return;
    const { width: natW, height: natH } = naturalSizeRef.current;
    const stage = getStage();
    const zoom = viewportRef.current.zoom;
    const { minZoom, maxZoom } = computeZoomLimits(Math.max(1, natW), Math.max(1, natH), stage);
    const next: ZoomHudSnapshot = {
      zoomPercent: Math.max(1, Math.round(zoom * 100)),
      atMinZoom: viewportReadyRef.current && zoom <= minZoom + 0.002,
      atMaxZoom: viewportReadyRef.current && zoom >= maxZoom - 0.002,
      preset:
        viewportReadyRef.current && natW > 0 && natH > 0
          ? detectZoomPreset(zoom, natW, natH, stage)
          : "fit",
      naturalWidth: natW,
      naturalHeight: natH,
    };
    setHudState((prev) =>
      prev.zoomPercent === next.zoomPercent &&
      prev.atMinZoom === next.atMinZoom &&
      prev.atMaxZoom === next.atMaxZoom &&
      prev.preset === next.preset &&
      prev.naturalWidth === next.naturalWidth &&
      prev.naturalHeight === next.naturalHeight
        ? prev
        : next,
    );
  }, [getStage]);

  const redrawCanvas = useCallback(
    (overrideItems?: readonly AnnotationItem[]) => {
      const canvas = canvasRef.current;
      if (canvas === null) return;
      const ctx = canvas.getContext("2d");
      if (ctx === null) return;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const { width: natW, height: natH } = naturalSizeRef.current;
      if (natW <= 0 || natH <= 0) return;
      const rect = getCurrentImageRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      const dprX = canvas.width / Math.max(1, window.innerWidth);
      const dprY = canvas.height / Math.max(1, window.innerHeight);
      const scaleX = viewportReadyRef.current ? viewportRef.current.zoom : rect.width / natW;
      const scaleY = viewportReadyRef.current ? viewportRef.current.zoom : rect.height / natH;

      const list = overrideItems ?? itemsRef.current;
      const needsMosaic =
        list.some((item) => item.type === "mosaic") || activeDraftRef.current?.type === "mosaic";
      const sourceData = needsMosaic ? ensureSourceSnapshot() : null;

      ctx.save();
      ctx.scale(dprX, dprY);
      ctx.beginPath();
      ctx.rect(rect.left, rect.top, rect.width, rect.height);
      ctx.clip();
      ctx.translate(rect.left, rect.top);
      ctx.scale(scaleX, scaleY);
      for (const item of list) {
        renderAnnotationItem(ctx, item, sourceData, natW, natH);
      }
      if (activeDraftRef.current !== null) {
        renderAnnotationItem(ctx, activeDraftRef.current, sourceData, natW, natH);
      }
      ctx.restore();
    },
    [ensureSourceSnapshot, getCurrentImageRect],
  );

  const syncViewportCanvasAndImage = useCallback(() => {
    const img = imageRef.current;
    const canvas = canvasRef.current;
    if (canvas !== null) {
      const vw = Math.max(1, Math.round(window.innerWidth));
      const vh = Math.max(1, Math.round(window.innerHeight));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pw = Math.max(1, Math.round(vw * dpr));
      const ph = Math.max(1, Math.round(vh * dpr));
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
    }

    if (img !== null && img.naturalWidth > 0 && img.naturalHeight > 0) {
      const natW = img.naturalWidth;
      const natH = img.naturalHeight;
      const prevNat = naturalSizeRef.current;
      const dimensionChanged =
        prevNat.width > 0 &&
        prevNat.height > 0 &&
        (prevNat.width !== natW || prevNat.height !== natH);
      naturalSizeRef.current = { width: natW, height: natH };

      const stage = getStage();
      lastStageRef.current = stage;

      if (dimensionChanged) {
        const scaleX = natW / prevNat.width;
        const scaleY = natH / prevNat.height;
        const uniform = (scaleX + scaleY) / 2;
        if (itemsRef.current.length > 0) {
          const scaled = itemsRef.current.map((item) => scaleAnnotationItem(item, scaleX, scaleY));
          itemsRef.current = scaled;
          setItems(scaled);
        }
        if (redoRef.current.length > 0) {
          const scaledRedo = redoRef.current.map((item) =>
            scaleAnnotationItem(item, scaleX, scaleY),
          );
          redoRef.current = scaledRedo;
          setRedoStack(scaledRedo);
        }
        if (activeDraftRef.current !== null) {
          activeDraftRef.current = scaleAnnotationItem(activeDraftRef.current, scaleX, scaleY);
        }
        if (dragStartRef.current !== null) {
          dragStartRef.current = {
            x: dragStartRef.current.x * scaleX,
            y: dragStartRef.current.y * scaleY,
          };
        }
        if (textDraftRef.current !== null) {
          const scaledDraft: TextDraftState = {
            ...textDraftRef.current,
            naturalX: textDraftRef.current.naturalX * scaleX,
            naturalY: textDraftRef.current.naturalY * scaleY,
            fontSizeNatural: Math.max(
              12,
              Math.round(textDraftRef.current.fontSizeNatural * uniform),
            ),
          };
          textDraftRef.current = scaledDraft;
          setTextDraft(scaledDraft);
        }
        if (viewportReadyRef.current) {
          const { minZoom, maxZoom } = computeZoomLimits(natW, natH, stage);
          const nextZoom = clamp(viewportRef.current.zoom / scaleX, minZoom, maxZoom);
          const clamped = clampPan(
            viewportRef.current.panX,
            viewportRef.current.panY,
            nextZoom,
            natW,
            natH,
            stage,
          );
          viewportRef.current = { zoom: nextZoom, panX: clamped.panX, panY: clamped.panY };
        }
      }

      if (!viewportReadyRef.current) {
        const initial = computeInitialViewport(natW, natH, stage);
        viewportRef.current = { zoom: initial.zoom, panX: initial.panX, panY: initial.panY };
        viewportReadyRef.current = true;
      }

      const { zoom, panX, panY } = viewportRef.current;
      const rect = getImageVisualRect(zoom, panX, panY, natW, natH, stage);
      img.dataset.readerStage = "true";
      img.style.width = `${rect.width}px`;
      img.style.height = `${rect.height}px`;
      img.style.transform = `translate3d(${rect.left}px, ${rect.top}px, 0)`;
    } else if (img !== null) {
      const rect = img.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0 && naturalSizeRef.current.width === 0) {
        naturalSizeRef.current = {
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
      }
    }

    redrawCanvas();
    updateZoomHudState();
    updateCursorRef.current();
  }, [getStage, imageRef, redrawCanvas, updateZoomHudState]);

  const animateViewportTo = useCallback(
    (target: ViewportState, durationMs = 135) => {
      cancelViewportAnim();
      const reduceMotion =
        typeof window.matchMedia === "function" &&
        window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      const current = viewportRef.current;
      const unchanged =
        Math.abs(target.zoom - current.zoom) < 0.002 &&
        Math.abs(target.panX - current.panX) < 0.5 &&
        Math.abs(target.panY - current.panY) < 0.5;
      if (reduceMotion || durationMs <= 0 || unchanged || !viewportReadyRef.current) {
        viewportRef.current = target;
        syncViewportCanvasAndImage();
        return;
      }
      const startZoom = current.zoom;
      const startPanX = current.panX;
      const startPanY = current.panY;
      const startTime = performance.now();
      const tick = (now: number) => {
        const t = Math.min(1, (now - startTime) / durationMs);
        const ease = 1 - (1 - t) ** 3;
        viewportRef.current = {
          zoom: startZoom + (target.zoom - startZoom) * ease,
          panX: startPanX + (target.panX - startPanX) * ease,
          panY: startPanY + (target.panY - startPanY) * ease,
        };
        syncViewportCanvasAndImage();
        if (t < 1) {
          animRafRef.current = window.requestAnimationFrame(tick);
        } else {
          animRafRef.current = 0;
        }
      };
      animRafRef.current = window.requestAnimationFrame(tick);
    },
    [cancelViewportAnim, syncViewportCanvasAndImage],
  );

  const commitTextDraft = useCallback(
    (save: boolean): boolean => {
      const draft = textDraftRef.current;
      if (draft === null) return true;
      const value = textValueRef.current.trim();
      if (save && value.length > 0) {
        const { width: natW, height: natH } = naturalSizeRef.current;
        const ctx = canvasRef.current?.getContext("2d") ?? null;
        if (ctx !== null && natW > 0 && natH > 0) {
          const layout = layoutTextAnnotation(
            ctx,
            {
              x: draft.naturalX,
              y: draft.naturalY,
              text: value,
              fontSize: draft.fontSizeNatural,
            },
            natW,
            natH,
          );
          if (layout.overflowsHeight) {
            announceStatus(
              labels.toastTextTooTall ??
                "Text is taller than the image; shorten it or use a smaller size",
              { holdMs: 3600 },
            );
            return false;
          }
        }
      }
      setTextDraft(null);
      setTextValue("");
      textDraftRef.current = null;
      textValueRef.current = "";
      if (save && value.length > 0) {
        const nextItem: AnnotationItem = {
          type: "text",
          x: draft.naturalX,
          y: draft.naturalY,
          text: value,
          color: draft.color,
          fontSize: draft.fontSizeNatural,
        };
        const nextItems = [...itemsRef.current, nextItem];
        itemsRef.current = nextItems;
        redoRef.current = [];
        setItems(nextItems);
        setRedoStack([]);
      }
      return true;
    },
    [announceStatus, labels.toastTextTooTall],
  );

  const applyViewportAction = useCallback(
    (
      computeTarget: (natW: number, natH: number, stage: StageBounds) => ViewportState,
      animated = true,
    ) => {
      if (!viewportReadyRef.current) {
        syncViewportCanvasAndImage();
      }
      if (!viewportReadyRef.current) return;
      if (!commitTextDraft(true)) return;
      const { width: natW, height: natH } = naturalSizeRef.current;
      if (natW <= 0 || natH <= 0) return;
      const stage = getStage();
      const target = computeTarget(natW, natH, stage);
      if (animated) {
        animateViewportTo(target, 135);
      } else {
        cancelViewportAnim();
        viewportRef.current = target;
        syncViewportCanvasAndImage();
      }
    },
    [animateViewportTo, cancelViewportAnim, commitTextDraft, getStage, syncViewportCanvasAndImage],
  );

  const handleZoomFit = useCallback(
    () => applyViewportAction((natW, natH, stage) => computeFitTarget(natW, natH, stage), true),
    [applyViewportAction],
  );

  const handleZoomActual = useCallback(
    () => applyViewportAction((natW, natH, stage) => computeActualTarget(natW, natH, stage), true),
    [applyViewportAction],
  );

  const handleZoomFitWidth = useCallback(
    () =>
      applyViewportAction((natW, natH, stage) => computeFitWidthTarget(natW, natH, stage), true),
    [applyViewportAction],
  );

  const handleZoomStep = useCallback(
    (direction: 1 | -1) =>
      applyViewportAction((natW, natH, stage) => {
        const { minZoom, maxZoom } = computeZoomLimits(natW, natH, stage);
        const nextZoom = stepZoom(viewportRef.current.zoom, direction, minZoom, maxZoom);
        return zoomAtAnchor(viewportRef.current, nextZoom, stage.cx, stage.cy, natW, natH, stage);
      }, true),
    [applyViewportAction],
  );

  const handleToggleFitOrActual = useCallback(
    () =>
      applyViewportAction((natW, natH, stage) => {
        const preset = detectZoomPreset(viewportRef.current.zoom, natW, natH, stage);
        return preset === "fit"
          ? computeActualTarget(natW, natH, stage)
          : computeFitTarget(natW, natH, stage);
      }, true),
    [applyViewportAction],
  );

  const handlePanBy = useCallback(
    (dx: number, dy: number) =>
      applyViewportAction((natW, natH, stage) => {
        const current = viewportRef.current;
        const clamped = clampPan(
          current.panX + dx,
          current.panY + dy,
          current.zoom,
          natW,
          natH,
          stage,
        );
        return { zoom: current.zoom, panX: clamped.panX, panY: clamped.panY };
      }, false),
    [applyViewportAction],
  );

  const canPanHorizontally = useCallback((): boolean => {
    if (!viewportReadyRef.current) return false;
    const { width: natW } = naturalSizeRef.current;
    if (natW <= 0) return false;
    const stage = getStage();
    return natW * viewportRef.current.zoom > stage.width + 1;
  }, [getStage]);

  useEffect(() => {
    redrawCanvas(items);
  }, [items, redrawCanvas]);

  // Synchronize viewport canvas, stage image transform, resize re-fit, and wheel gestures.
  useEffect(() => {
    const img = imageRef.current;
    if (img === null) return;
    const dialog = dialogRef.current;
    let syncRafId: number | null = null;

    const syncStageInsets = () => {
      if (dialog !== null)
        windowTopInsetRef.current =
          Number.parseFloat(window.getComputedStyle(dialog).scrollPaddingTop) || 0;
      if (dockWrapRef.current === null) return;
      const dockHeight = dockWrapRef.current.getBoundingClientRect().height;
      if (dockHeight > 0) {
        const clearancePx = Math.max(92, Math.ceil(dockHeight + 36));
        dockBottomInsetRef.current = clearancePx;
        if (dialog !== null) {
          const clearance = `${clearancePx}px`;
          if (dialog.style.getPropertyValue("--dsh-annotator-clearance") !== clearance) {
            dialog.style.setProperty("--dsh-annotator-clearance", clearance);
          }
        }
      }
    };

    const handleResize = () => {
      cancelViewportAnim();
      syncStageInsets();
      if (!viewportReadyRef.current || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        syncViewportCanvasAndImage();
        return;
      }
      const prevPreset = detectZoomPreset(
        viewportRef.current.zoom,
        img.naturalWidth,
        img.naturalHeight,
        lastStageRef.current,
      );
      const nextStage = getStage();
      lastStageRef.current = nextStage;
      if (
        prevPreset === "fit" &&
        Math.abs(viewportRef.current.panX) < 1 &&
        Math.abs(viewportRef.current.panY) < 1
      ) {
        const nextFit = computeFitTarget(img.naturalWidth, img.naturalHeight, nextStage);
        viewportRef.current = nextFit;
      } else {
        const clamped = clampPan(
          viewportRef.current.panX,
          viewportRef.current.panY,
          viewportRef.current.zoom,
          img.naturalWidth,
          img.naturalHeight,
          nextStage,
        );
        viewportRef.current = {
          zoom: viewportRef.current.zoom,
          panX: clamped.panX,
          panY: clamped.panY,
        };
      }
      syncViewportCanvasAndImage();
    };

    const scheduleResize = () => {
      if (syncRafId !== null) return;
      syncRafId = window.requestAnimationFrame(() => {
        syncRafId = null;
        handleResize();
      });
    };

    const onImgLoad = () => {
      cancelViewportAnim();
      sourceImageDataRef.current = null;
      sourceSnapshotKeyRef.current = "";
      readableSourceImgRef.current = null;
      mosaicProbeKeyRef.current = "";
      syncStageInsets();
      syncViewportCanvasAndImage();
      probePixelReadability();
    };

    const onWheel = (event: WheelEvent) => {
      if (
        event.target instanceof Node &&
        (dockWrapRef.current?.contains(event.target) === true ||
          zoomHudRef.current?.contains(event.target) === true ||
          textEditorRef.current?.contains(event.target) === true)
      ) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (!viewportReadyRef.current) return;
      if (!commitTextDraft(true)) return;
      cancelViewportAnim();

      const { width: natW, height: natH } = naturalSizeRef.current;
      if (natW <= 0 || natH <= 0) return;
      const stage = getStage();

      // Shift + Wheel pans smoothly (especially handy for long screenshots).
      if (event.shiftKey && !event.ctrlKey) {
        const dx = -normalizeWheelDelta(event.deltaX, event.deltaMode, window.innerWidth);
        const dy = -normalizeWheelDelta(event.deltaY, event.deltaMode, window.innerHeight);
        const current = viewportRef.current;
        const clamped = clampPan(
          current.panX + dx,
          current.panY + dy,
          current.zoom,
          natW,
          natH,
          stage,
        );
        viewportRef.current = { zoom: current.zoom, panX: clamped.panX, panY: clamped.panY };
        syncViewportCanvasAndImage();
        return;
      }

      const { minZoom, maxZoom } = computeZoomLimits(natW, natH, stage);
      const nextZoom = computeWheelZoom(
        viewportRef.current.zoom,
        event.deltaY,
        event.deltaMode,
        Boolean(event.ctrlKey),
        minZoom,
        maxZoom,
        window.innerHeight,
      );
      viewportRef.current = zoomAtAnchor(
        viewportRef.current,
        nextZoom,
        event.clientX,
        event.clientY,
        natW,
        natH,
        stage,
      );
      syncViewportCanvasAndImage();
    };

    syncStageInsets();
    syncViewportCanvasAndImage();
    const rafId = window.requestAnimationFrame(() => {
      syncStageInsets();
      syncViewportCanvasAndImage();
    });
    probePixelReadability();

    const resizeObserver = new ResizeObserver(scheduleResize);
    if (dialog !== null) resizeObserver.observe(dialog);
    if (dockWrapRef.current !== null) resizeObserver.observe(dockWrapRef.current);
    img.addEventListener("load", onImgLoad);
    dialog?.addEventListener("wheel", onWheel, { passive: false });
    window.addEventListener("resize", scheduleResize);

    return () => {
      window.cancelAnimationFrame(rafId);
      if (syncRafId !== null) window.cancelAnimationFrame(syncRafId);
      resizeObserver.disconnect();
      img.removeEventListener("load", onImgLoad);
      dialog?.removeEventListener("wheel", onWheel);
      window.removeEventListener("resize", scheduleResize);
      dialog?.style.removeProperty("--dsh-annotator-clearance");
      delete img.dataset.readerStage;
      img.style.removeProperty("width");
      img.style.removeProperty("height");
      img.style.removeProperty("transform");
    };
  }, [
    cancelViewportAnim,
    commitTextDraft,
    dialogRef,
    getStage,
    imageRef,
    probePixelReadability,
    src,
    syncViewportCanvasAndImage,
  ]);

  useEffect(() => {
    if (textDraft === null) return;
    textEditorRef.current?.focus();
  }, [textDraft]);

  const selectTool = useCallback(
    (nextTool: AnnotationTool) => {
      if (committingRef.current) return;
      if (nextTool === "mosaic" && !mosaicAvailableRef.current) {
        announceStatus(labels.toastCorsError);
        return;
      }
      if (!commitTextDraft(true)) return;
      setTool(nextTool);
      setStyleOpen(false);
    },
    [announceStatus, commitTextDraft, labels.toastCorsError],
  );

  const handleUndo = useCallback(() => {
    if (committingRef.current) return;
    if (!commitTextDraft(true)) return;
    const current = itemsRef.current;
    if (current.length === 0) return;
    const removed = current[current.length - 1]!;
    setItems(current.slice(0, -1));
    setRedoStack((prev) => [...prev, removed]);
  }, [commitTextDraft]);

  const handleRedo = useCallback(() => {
    if (committingRef.current) return;
    if (!commitTextDraft(true)) return;
    const currentRedo = redoRef.current;
    if (currentRedo.length === 0) return;
    const restored = currentRedo[currentRedo.length - 1]!;
    setRedoStack(currentRedo.slice(0, -1));
    setItems((prev) => [...prev, restored]);
  }, [commitTextDraft]);

  const handleClear = useCallback(() => {
    if (committingRef.current) return;
    if (!commitTextDraft(true)) return;
    if (itemsRef.current.length === 0) return;
    setItems([]);
    setRedoStack([]);
  }, [commitTextDraft]);

  const renderCompositeBlob = useCallback(
    async (profile: AnnotatorExportProfile = "archive") => {
      if (!commitTextDraft(true)) {
        throw new Error("TEXT_TOO_TALL");
      }
      const img = imageRef.current;
      if (img === null || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        throw new Error("Image is not ready");
      }
      const baseNatW = img.naturalWidth;
      const baseNatH = img.naturalHeight;
      let snapshotItems: readonly AnnotationItem[] = [...itemsRef.current];
      let targetImg: HTMLImageElement = img;
      let targetFallbackSrc = src;

      if (ensureOriginalReady !== undefined) {
        try {
          const originalUrl = await ensureOriginalReady();
          const currentImg = imageRef.current ?? img;
          const currentSrc = currentImg.currentSrc || currentImg.src || src;
          if (originalUrl !== null && originalUrl !== "") {
            if (
              originalUrl === currentSrc &&
              currentImg.complete &&
              currentImg.naturalWidth > 0 &&
              currentImg.naturalHeight > 0
            ) {
              targetImg = currentImg;
              targetFallbackSrc = originalUrl;
            } else {
              const loadedOriginal = await new Promise<HTMLImageElement | null>((resolve) => {
                const loader = new Image();
                const timer = window.setTimeout(() => {
                  loader.onload = null;
                  loader.onerror = null;
                  resolve(null);
                }, 8000);
                loader.onload = () => {
                  window.clearTimeout(timer);
                  loader.onload = null;
                  loader.onerror = null;
                  resolve(loader.naturalWidth > 0 && loader.naturalHeight > 0 ? loader : null);
                };
                loader.onerror = () => {
                  window.clearTimeout(timer);
                  loader.onload = null;
                  loader.onerror = null;
                  resolve(null);
                };
                loader.src = originalUrl;
              });
              if (loadedOriginal !== null) {
                targetImg = loadedOriginal;
                targetFallbackSrc = originalUrl;
              }
            }
          }
        } catch {
          // Fall back to the currently displayed image if original wait rejects.
        }
      }

      if (
        targetImg.naturalWidth > 0 &&
        targetImg.naturalHeight > 0 &&
        (targetImg.naturalWidth !== baseNatW || targetImg.naturalHeight !== baseNatH)
      ) {
        const scaleX = targetImg.naturalWidth / baseNatW;
        const scaleY = targetImg.naturalHeight / baseNatH;
        snapshotItems = snapshotItems.map((item) => scaleAnnotationItem(item, scaleX, scaleY));
      }

      const sourceKey = `${targetImg.currentSrc || targetImg.src}:${targetImg.naturalWidth}x${targetImg.naturalHeight}`;
      const readableSource =
        readableSourceImgRef.current?.key === sourceKey ? readableSourceImgRef.current.img : null;
      return exportCompositePng({
        img: targetImg,
        fallbackSrc: targetFallbackSrc,
        readableSource,
        items: snapshotItems,
        profile,
        onCorsImageLoaded: (corsImage) => {
          readableSourceImgRef.current = { key: sourceKey, img: corsImage };
        },
      });
    },
    [commitTextDraft, ensureOriginalReady, imageRef, src],
  );

  const handleExportError = useCallback(
    (error: unknown) => {
      if (error instanceof Error && error.message === "TEXT_TOO_TALL") return;
      const isSecurityError = error instanceof DOMException && error.name === "SecurityError";
      announceStatus(isSecurityError ? labels.toastCorsError : labels.toastExportError);
    },
    [announceStatus, labels.toastCorsError, labels.toastExportError],
  );

  const handleCopyPng = useCallback(async () => {
    try {
      const blobPromise = renderCompositeBlob().then((res) => res.blob);
      const copied = await copyPngPromiseToClipboard(blobPromise);
      announceStatus(copied ? labels.toastCopied : labels.toastExportError);
    } catch (error) {
      handleExportError(error);
    }
  }, [
    announceStatus,
    handleExportError,
    labels.toastCopied,
    labels.toastExportError,
    renderCompositeBlob,
  ]);

  const handleSavePng = useCallback(async () => {
    try {
      const { blob } = await renderCompositeBlob();
      const outputName = buildAnnotatedFilename(fileName);
      await downloadPngBlob(blob, outputName, document);
      announceStatus(labels.toastSaved);
    } catch (error) {
      handleExportError(error);
    }
  }, [announceStatus, fileName, handleExportError, labels.toastSaved, renderCompositeBlob]);

  const handleCommitToComposer = useCallback(
    async (mode: "insert" | "replace") => {
      if (committingRef.current || !mountedRef.current) return;
      committingRef.current = true;
      onCommittingChange?.(true);
      setCommitting(true);
      setStyleOpen(false);
      const hadActiveDraft = activeDraftRef.current !== null;
      drawingPointerIdRef.current = null;
      dragStartRef.current = null;
      activeDraftRef.current = null;
      if (hadActiveDraft) redrawCanvas();
      try {
        const { blob, mimeType } = await renderCompositeBlob("composer");
        if (!mountedRef.current) return;
        const ext = mimeType === "image/jpeg" ? "jpg" : mimeType === "image/webp" ? "webp" : "png";
        const outputName = buildAnnotatedFilename(fileName, new Date(), ext);
        const file = markPreOptimizedImageFile(
          new File([blob], outputName, {
            type: mimeType,
            lastModified: Date.now(),
          }),
        );
        const callback = mode === "replace" && onReplace !== undefined ? onReplace : onInsert;
        if (callback !== undefined) {
          const accepted = await callback(file);
          if (!mountedRef.current) return;
          if (accepted !== false) {
            onClose();
            return;
          }
        }
        announceStatus(labels.toastFallbackCopy, { showCopyAction: true, holdMs: 5000 });
      } catch (error) {
        if (mountedRef.current) handleExportError(error);
      } finally {
        committingRef.current = false;
        if (mountedRef.current) {
          onCommittingChange?.(false);
          setCommitting(false);
        }
      }
    },
    [
      announceStatus,
      fileName,
      handleExportError,
      labels.toastFallbackCopy,
      onClose,
      onCommittingChange,
      onInsert,
      onReplace,
      redrawCanvas,
      renderCompositeBlob,
    ],
  );

  const {
    handleCanvasPointerDown,
    handleCanvasPointerMove,
    finishCanvasStroke,
    handleCanvasDoubleClick,
    updateCanvasCursor,
  } = useImageAnnotatorPointer({
    canvasRef,
    naturalSizeRef,
    viewportRef,
    viewportReadyRef,
    spacePressedRef,
    styleOpenRef,
    committingRef,
    toolRef,
    colorRef,
    sizeKeyRef,
    itemsRef,
    textDraftRef,
    activeDraftRef,
    dragStartRef,
    drawingPointerIdRef,
    lastDrawEndAtRef,
    corsErrorMessage: labels.toastCorsError,
    getStage,
    getCurrentImageRect,
    cancelViewportAnim,
    animateViewportTo,
    setStyleOpen,
    setTextValue,
    setTextDraft,
    setItems,
    setRedoStack,
    setMosaicAvailable,
    syncViewport: syncViewportCanvasAndImage,
    commitTextDraft,
    ensureSourceSnapshot,
    announceStatus,
    redrawCanvas,
    onClose,
  });

  useLayoutEffect(() => {
    updateCursorRef.current = updateCanvasCursor;
  }, [updateCanvasCursor]);

  const setSpacePan = useCallback(
    (active: boolean) => {
      if (spacePressedRef.current === active) return;
      spacePressedRef.current = active;
      updateCanvasCursor();
    },
    [updateCanvasCursor],
  );

  useImageAnnotatorShortcuts({
    dialogRef,
    dockWrapRef,
    zoomHudRef,
    toolbarRef,
    popoverRef,
    styleTriggerRef,
    textEditorRef,
    textDraftRef,
    styleOpenRef,
    lastDrawEndAtRef,
    hasInsert: onInsert !== undefined,
    hasReplace: onReplace !== undefined,
    hasNavigation,
    canPanHorizontally,
    isImeGuarded,
    setStyleOpen,
    setSpacePan,
    commitTextDraft,
    selectTool,
    handleZoomIn: () => handleZoomStep(1),
    handleZoomOut: () => handleZoomStep(-1),
    handleZoomFit,
    handleZoomActual,
    handleZoomFitWidth,
    handlePanBy,
    handleUndo,
    handleRedo,
    handleCopyPng,
    handleCommitToComposer,
  });

  const handleTextEditorKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
    const composing = isImeGuarded(event.nativeEvent);
    if (event.key === "Escape" && !composing) {
      event.preventDefault();
      event.stopPropagation();
      commitTextDraft(false);
    } else if (event.key === "Enter" && !event.shiftKey && !composing) {
      event.preventDefault();
      event.stopPropagation();
      commitTextDraft(true);
    }
  };

  const canUndo = !committing && items.length > 0;
  const canRedo = !committing && redoStack.length > 0;
  const hasComposerAction = onReplace !== undefined || onInsert !== undefined;
  const primaryMode: "replace" | "insert" = onReplace !== undefined ? "replace" : "insert";
  const maxTextEditorWidth =
    textDraft === null
      ? 440
      : Math.max(108, Math.min(440, window.innerWidth - textDraft.screenX - 12));
  const maxTextEditorHeight =
    textDraft === null ? 240 : Math.max(40, window.innerHeight - textDraft.screenY - 16);

  return (
    <>
      <canvas
        ref={canvasRef}
        className={css.canvas}
        data-image-annotator-canvas=""
        data-tool={tool}
        data-cursor="default"
        onMouseDown={(event) => {
          if (event.button === 1) event.preventDefault();
          event.stopPropagation();
        }}
        onPointerDown={handleCanvasPointerDown}
        onPointerMove={handleCanvasPointerMove}
        onPointerUp={finishCanvasStroke}
        onPointerCancel={finishCanvasStroke}
        onDoubleClick={handleCanvasDoubleClick}
        onClick={(event) => event.stopPropagation()}
      />

      <ImageReaderZoomHud
        zoomHudRef={zoomHudRef}
        labels={labels}
        zoomPercent={hudState.zoomPercent}
        atMinZoom={hudState.atMinZoom}
        atMaxZoom={hudState.atMaxZoom}
        preset={hudState.preset}
        naturalWidth={hudState.naturalWidth}
        naturalHeight={hudState.naturalHeight}
        onZoomOut={() => handleZoomStep(-1)}
        onZoomIn={() => handleZoomStep(1)}
        onToggleFitOrActual={handleToggleFitOrActual}
        onZoomFit={handleZoomFit}
        onZoomActual={handleZoomActual}
        onZoomFitWidth={handleZoomFitWidth}
      />

      {textDraft !== null && (
        <textarea
          ref={textEditorRef}
          rows={1}
          className={css.textEditor}
          data-image-annotator-ui=""
          data-image-annotator-text-editor=""
          placeholder={labels.textPlaceholder}
          aria-label={labels.textPlaceholder}
          value={textValue}
          style={{
            left: `${textDraft.screenX}px`,
            top: `${textDraft.screenY}px`,
            maxWidth: `${maxTextEditorWidth}px`,
            maxHeight: `${maxTextEditorHeight}px`,
            overflowY: "auto",
            fontSize: `${textDraft.fontSizeScreen}px`,
            color: "var(--dsw-alias-label-primary)",
          }}
          onChange={(event) => {
            setTextValue(event.target.value);
            const el = event.target;
            const availableWidth = Math.max(
              108,
              Math.min(440, window.innerWidth - textDraft.screenX - 12),
            );
            const availableHeight = Math.max(40, window.innerHeight - textDraft.screenY - 16);
            el.style.maxWidth = `${availableWidth}px`;
            el.style.maxHeight = `${availableHeight}px`;
            el.style.width = "auto";
            el.style.width = `${Math.max(108, Math.min(availableWidth, el.scrollWidth + 14))}px`;
            el.style.height = "auto";
            el.style.height = `${Math.max(30, Math.min(availableHeight, el.scrollHeight + 2))}px`;
          }}
          onKeyDown={handleTextEditorKeyDown}
          onBlur={() => {
            commitTextDraft(true);
          }}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        />
      )}

      <ImageAnnotatorToolbar
        dockWrapRef={dockWrapRef}
        toolbarRef={toolbarRef}
        popoverRef={popoverRef}
        styleTriggerRef={styleTriggerRef}
        popoverId={popoverId}
        labels={labels}
        tool={tool}
        color={color}
        sizeKey={sizeKey}
        activeSizePreset={activeSizePreset}
        styleOpen={styleOpen}
        committing={committing}
        mosaicAvailable={mosaicAvailable}
        canUndo={canUndo}
        canRedo={canRedo}
        hasComposerAction={hasComposerAction}
        hasDualComposerActions={onReplace !== undefined && onInsert !== undefined}
        primaryMode={primaryMode}
        statusMessage={statusMessage}
        statusShowCopyAction={statusShowCopyAction}
        onSelectTool={selectTool}
        onSelectColor={setColor}
        onSelectSize={setSizeKey}
        onToggleStyle={() => setStyleOpen((open) => !open)}
        onUndo={handleUndo}
        onRedo={handleRedo}
        onClear={handleClear}
        onCopyPng={() => void handleCopyPng()}
        onSavePng={() => void handleSavePng()}
        onCommitToComposer={(mode) => void handleCommitToComposer(mode)}
      />
    </>
  );
}
