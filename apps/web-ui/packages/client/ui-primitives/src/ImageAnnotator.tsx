/**
 * Lazy-loaded inline image annotator overlay mounted inside ImageLightbox / GroupImageLightbox.
 * Provides drawing, text, numbered step badges, mosaic redaction, undo/redo, copy/save PNG,
 * and one-click insert/replace back into the active composer.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import clsx from "clsx";
import {
  ANNOTATION_COLORS,
  ANNOTATION_SIZE_PRESETS,
  buildAnnotatedFilename,
  constrainDragPoint,
  nextAnnotationNumber,
  renderAnnotationItem,
  resolveImageAnnotatorLabels,
  scaleAnnotationItem,
  scaleStrokeWidth,
  type AnnotationItem,
  type AnnotationPoint,
  type AnnotationSizeKey,
  type AnnotationTool,
  type ImageAnnotatorLabels,
} from "./image-annotator-core.ts";
import {
  IconCheckOutlineRegular,
  IconCopyOutlineRegular,
  IconDownloadOutlineRegular,
  IconPlusOutlineRegular,
  IconTrashOutlineRegular,
} from "./icons/index.tsx";
import { observeComposition } from "./keyboard-composition.ts";
import css from "./ImageAnnotator.module.css";

export interface ImageAnnotatorProps {
  /** Image element being previewed inside the lightbox. */
  readonly imageRef: RefObject<HTMLImageElement | null>;
  /** Lightbox dialog root element (used for layout sync and backdrop click guards). */
  readonly dialogRef: RefObject<HTMLElement | null>;
  /** Original image source URL. */
  readonly src: string;
  /** Suggested base filename when exporting an annotated PNG. */
  readonly fileName?: string | undefined;
  /** Optional localized toolbar and status strings. */
  readonly labels?: Partial<ImageAnnotatorLabels> | undefined;
  /** Insert the exported PNG file into the active composer. Return false to fall back to clipboard. */
  readonly onInsert?: ((file: File) => boolean | void | Promise<boolean | void>) | undefined;
  /** Replace the currently previewed staged composer image with the exported PNG file. */
  readonly onReplace?: ((file: File) => boolean | void | Promise<boolean | void>) | undefined;
  /** Dismiss the enclosing lightbox. */
  readonly onClose: () => void;
  /** Notify the enclosing lightbox when the annotator owns active canvas gestures (tool !== "view"). */
  readonly onActiveToolChange?: ((tool: AnnotationTool) => void) | undefined;
}

interface TextDraftState {
  readonly naturalX: number;
  readonly naturalY: number;
  readonly screenX: number;
  readonly screenY: number;
  readonly fontSizeNatural: number;
  readonly fontSizeScreen: number;
  readonly color: string;
}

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

const TOOL_ORDER: readonly AnnotationTool[] = [
  "view",
  "rect",
  "ellipse",
  "arrow",
  "pen",
  "highlighter",
  "text",
  "number",
  "mosaic",
];

function ToolGlyph({ tool }: { readonly tool: AnnotationTool }): ReactNode {
  switch (tool) {
    case "view":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M5 4l6.5 16 2.6-5.9L20 11.5z" />
        </svg>
      );
    case "rect":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3.5" y="5.5" width="17" height="13" rx="2.5" />
        </svg>
      );
    case "ellipse":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          aria-hidden="true"
        >
          <ellipse cx="12" cy="12" rx="8.5" ry="6.5" />
        </svg>
      );
    case "arrow":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M6 18L18 6" />
          <path d="M9.5 6H18v8.5" />
        </svg>
      );
    case "pen":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M17 3.5a2.12 2.12 0 0 1 3 3L7.5 19l-4 1 1-4z" />
        </svg>
      );
    case "highlighter":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m9 11-6 6v3h9l3-3" />
          <path d="m21 12-4.6 4.6a2 2 0 0 1-2.8 0l-5.2-5.2a2 2 0 0 1 0-2.8L13 4" />
        </svg>
      );
    case "text":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.85"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M5 7V5h14v2" />
          <path d="M12 5v14" />
          <path d="M9 19h6" />
        </svg>
      );
    case "number":
      return (
        <svg
          width="16"
          height="16"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="8.5" />
          <path d="M10.5 9.8 12.2 8.2V16" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      );
    case "mosaic":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <rect x="4" y="4" width="4.5" height="4.5" rx="1" />
          <rect x="13" y="4" width="4.5" height="4.5" rx="1" opacity="0.45" />
          <rect x="8.5" y="8.5" width="4.5" height="4.5" rx="1" opacity="0.72" />
          <rect x="17.5" y="8.5" width="2.5" height="4.5" rx="0.8" opacity="0.35" />
          <rect x="4" y="13" width="4.5" height="4.5" rx="1" opacity="0.45" />
          <rect x="13" y="13" width="4.5" height="4.5" rx="1" />
          <rect x="8.5" y="17.5" width="4.5" height="2.5" rx="0.8" opacity="0.4" />
          <rect x="17.5" y="17.5" width="2.5" height="2.5" rx="0.8" />
        </svg>
      );
  }
}

function ActionGlyph({
  kind,
}: {
  readonly kind: "undo" | "redo" | "clear" | "copy" | "save" | "check" | "plus";
}): ReactNode {
  switch (kind) {
    case "undo":
      return (
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M9 14 4 9l5-5" />
          <path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" />
        </svg>
      );
    case "redo":
      return (
        <svg
          width="15"
          height="15"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="m15 14 5-5-5-5" />
          <path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13" />
        </svg>
      );
    case "clear":
      return <IconTrashOutlineRegular size={15} aria-hidden="true" />;
    case "copy":
      return <IconCopyOutlineRegular size={15} aria-hidden="true" />;
    case "save":
      return <IconDownloadOutlineRegular size={15} aria-hidden="true" />;
    case "check":
      return <IconCheckOutlineRegular size={14} aria-hidden="true" />;
    case "plus":
      return <IconPlusOutlineRegular size={15} aria-hidden="true" />;
  }
}

async function copyPngPromiseToClipboard(blobPromise: Promise<Blob>): Promise<boolean> {
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof ClipboardItem === "undefined"
  ) {
    // Ensure caller still observes rejection if encoding itself failed.
    await blobPromise;
    return false;
  }
  try {
    // Pass the PNG Blob Promise synchronously inside the user gesture so Safari/WebKit
    // preserves clipboard activation across async canvas encoding.
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blobPromise })]);
    return true;
  } catch (writeError) {
    // Rethrow underlying encoding/CORS errors so the caller surfaces the real export error.
    const blob = await blobPromise;
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      return true;
    } catch {
      void writeError;
      return false;
    }
  }
}

function readImagePixels(
  sourceImg: HTMLImageElement,
  natW: number,
  natH: number,
): ImageData | null {
  try {
    const offscreen = document.createElement("canvas");
    offscreen.width = natW;
    offscreen.height = natH;
    const ctx = offscreen.getContext("2d", { willReadFrequently: true });
    if (ctx === null) return null;
    ctx.drawImage(sourceImg, 0, 0, natW, natH);
    return ctx.getImageData(0, 0, natW, natH);
  } catch {
    return null;
  }
}

function downloadPngBlob(blob: Blob, filename: string, doc: Document): void {
  const url = URL.createObjectURL(blob);
  const anchor = doc.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  doc.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** Inline image annotation canvas + floating toolbar dock. */
export default function ImageAnnotator({
  imageRef,
  dialogRef,
  src,
  fileName,
  labels: partialLabels,
  onInsert,
  onReplace,
  onClose,
  onActiveToolChange,
}: ImageAnnotatorProps): ReactNode {
  const labels = useMemo(() => resolveImageAnnotatorLabels(partialLabels), [partialLabels]);
  const popoverId = useId();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const dockWrapRef = useRef<HTMLDivElement | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const textEditorRef = useRef<HTMLTextAreaElement | null>(null);

  const [tool, setTool] = useState<AnnotationTool>("rect");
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

  const itemsRef = useRef<readonly AnnotationItem[]>(items);
  itemsRef.current = items;
  const redoRef = useRef<readonly AnnotationItem[]>(redoStack);
  redoRef.current = redoStack;
  const toolRef = useRef<AnnotationTool>(tool);
  toolRef.current = tool;
  const colorRef = useRef<string>(color);
  colorRef.current = color;
  const sizeKeyRef = useRef<AnnotationSizeKey>(sizeKey);
  sizeKeyRef.current = sizeKey;
  const textDraftRef = useRef<TextDraftState | null>(textDraft);
  textDraftRef.current = textDraft;
  const textValueRef = useRef<string>(textValue);
  textValueRef.current = textValue;
  const styleOpenRef = useRef<boolean>(styleOpen);
  styleOpenRef.current = styleOpen;
  const mosaicAvailableRef = useRef<boolean>(mosaicAvailable);
  mosaicAvailableRef.current = mosaicAvailable;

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
  const statusTimerRef = useRef<number | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const imeGuardCacheRef = useRef<WeakMap<globalThis.KeyboardEvent, boolean>>(new WeakMap());
  const committingRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);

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

  useEffect(() => {
    mountedRef.current = true;
    const composition = observeComposition(document);
    compositionRef.current = composition;
    return () => {
      mountedRef.current = false;
      composition.dispose();
      compositionRef.current = null;
      if (statusTimerRef.current !== null) window.clearTimeout(statusTimerRef.current);
    };
  }, []);

  useEffect(() => {
    onActiveToolChange?.(tool);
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
    const directData = readImagePixels(img, img.naturalWidth, img.naturalHeight);
    if (directData !== null) {
      sourceImageDataRef.current = directData;
      sourceSnapshotKeyRef.current = key;
      readableSourceImgRef.current = { key, img };
      return directData;
    }
    if (readableSourceImgRef.current?.key === key) {
      const cachedData = readImagePixels(
        readableSourceImgRef.current.img,
        img.naturalWidth,
        img.naturalHeight,
      );
      if (cachedData !== null) {
        sourceImageDataRef.current = cachedData;
        sourceSnapshotKeyRef.current = key;
        return cachedData;
      }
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

    if (ensureSourceSnapshot() !== null) {
      if (mountedRef.current) setMosaicAvailable(true);
      return;
    }

    if (/^(?:data|blob):/iu.test(candidateSrc)) {
      if (mountedRef.current) {
        setMosaicAvailable(false);
        if (toolRef.current === "mosaic") setTool("rect");
      }
      return;
    }

    if (mountedRef.current) {
      setMosaicAvailable(false);
      if (toolRef.current === "mosaic") setTool("rect");
    }

    const reloaded = new Image();
    reloaded.crossOrigin = "anonymous";
    reloaded.onload = () => {
      if (!mountedRef.current || mosaicProbeKeyRef.current !== key) return;
      const data = readImagePixels(reloaded, natW, natH);
      if (data !== null) {
        readableSourceImgRef.current = { key, img: reloaded };
        sourceImageDataRef.current = data;
        sourceSnapshotKeyRef.current = key;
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
  }, [ensureSourceSnapshot, imageRef, src]);

  const redrawCanvas = useCallback(
    (overrideItems?: readonly AnnotationItem[]) => {
      const canvas = canvasRef.current;
      if (canvas === null) return;
      const ctx = canvas.getContext("2d");
      if (ctx === null) return;
      const { width: natW, height: natH } = naturalSizeRef.current;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (natW <= 0 || natH <= 0) return;
      const list = overrideItems ?? itemsRef.current;
      const needsMosaic =
        list.some((item) => item.type === "mosaic") || activeDraftRef.current?.type === "mosaic";
      const sourceData = needsMosaic ? ensureSourceSnapshot() : null;
      for (const item of list) {
        renderAnnotationItem(ctx, item, sourceData, natW, natH);
      }
      if (activeDraftRef.current !== null) {
        renderAnnotationItem(ctx, activeDraftRef.current, sourceData, natW, natH);
      }
    },
    [ensureSourceSnapshot],
  );

  const syncCanvasRect = useCallback(() => {
    const img = imageRef.current;
    const canvas = canvasRef.current;
    if (img === null || canvas === null) return;
    const rect = img.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const natW = img.naturalWidth || Math.round(rect.width);
    const natH = img.naturalHeight || Math.round(rect.height);
    if (natW <= 0 || natH <= 0) return;

    const prevNat = naturalSizeRef.current;
    const dimensionChanged =
      prevNat.width > 0 &&
      prevNat.height > 0 &&
      (prevNat.width !== natW || prevNat.height !== natH);
    const resized = canvas.width !== natW || canvas.height !== natH;
    naturalSizeRef.current = { width: natW, height: natH };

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
        const scaledRedo = redoRef.current.map((item) => scaleAnnotationItem(item, scaleX, scaleY));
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
          fontSizeNatural: Math.max(12, Math.round(textDraftRef.current.fontSizeNatural * uniform)),
        };
        textDraftRef.current = scaledDraft;
        setTextDraft(scaledDraft);
      }
    }

    if (resized) {
      canvas.width = natW;
      canvas.height = natH;
    }
    canvas.style.left = `${rect.left}px`;
    canvas.style.top = `${rect.top}px`;
    canvas.style.width = `${rect.width}px`;
    canvas.style.height = `${rect.height}px`;
    if (resized || dimensionChanged) redrawCanvas();
  }, [imageRef, redrawCanvas]);

  useEffect(() => {
    redrawCanvas(items);
  }, [items, redrawCanvas]);

  useEffect(() => {
    const img = imageRef.current;
    if (img === null) return;
    const dialog = dialogRef.current;
    let syncRafId: number | null = null;
    const syncDockClearance = () => {
      if (dialog === null || dockWrapRef.current === null) return;
      const dockHeight = dockWrapRef.current.getBoundingClientRect().height;
      if (dockHeight > 0) {
        const clearance = `${Math.max(92, Math.ceil(dockHeight + 36))}px`;
        if (dialog.style.getPropertyValue("--dsh-annotator-clearance") !== clearance) {
          dialog.style.setProperty("--dsh-annotator-clearance", clearance);
        }
      }
    };
    const syncAll = () => {
      syncDockClearance();
      syncCanvasRect();
    };
    const scheduleSync = () => {
      if (syncRafId !== null) return;
      syncRafId = window.requestAnimationFrame(() => {
        syncRafId = null;
        syncAll();
      });
    };
    syncAll();
    const rafId = window.requestAnimationFrame(syncAll);
    const onImgLoad = () => {
      sourceImageDataRef.current = null;
      sourceSnapshotKeyRef.current = "";
      readableSourceImgRef.current = null;
      mosaicProbeKeyRef.current = "";
      syncAll();
      probePixelReadability();
    };
    probePixelReadability();
    const resizeObserver = new ResizeObserver(scheduleSync);
    resizeObserver.observe(img);
    if (dialog !== null) resizeObserver.observe(dialog);
    if (dockWrapRef.current !== null) resizeObserver.observe(dockWrapRef.current);
    img.addEventListener("load", onImgLoad);
    img.addEventListener("lightboxtransform", syncCanvasRect);
    window.addEventListener("resize", scheduleSync);
    return () => {
      window.cancelAnimationFrame(rafId);
      if (syncRafId !== null) window.cancelAnimationFrame(syncRafId);
      resizeObserver.disconnect();
      img.removeEventListener("load", onImgLoad);
      img.removeEventListener("lightboxtransform", syncCanvasRect);
      window.removeEventListener("resize", scheduleSync);
      dialog?.style.removeProperty("--dsh-annotator-clearance");
    };
  }, [dialogRef, imageRef, probePixelReadability, src, styleOpen, syncCanvasRect]);

  const commitTextDraft = useCallback((save: boolean) => {
    const draft = textDraftRef.current;
    if (draft === null) return;
    const value = textValueRef.current.trim();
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
  }, []);

  useEffect(() => {
    if (textDraft === null) return;
    const el = textEditorRef.current;
    if (el !== null) {
      el.focus();
    }
  }, [textDraft]);

  const selectTool = useCallback(
    (nextTool: AnnotationTool) => {
      if (committingRef.current) return;
      if (nextTool === "mosaic" && !mosaicAvailableRef.current) {
        announceStatus(labels.toastCorsError);
        return;
      }
      commitTextDraft(true);
      setTool(nextTool);
      setStyleOpen(false);
    },
    [announceStatus, commitTextDraft, labels.toastCorsError],
  );

  const handleUndo = useCallback(() => {
    if (committingRef.current) return;
    commitTextDraft(true);
    const current = itemsRef.current;
    if (current.length === 0) return;
    const removed = current[current.length - 1]!;
    setItems(current.slice(0, -1));
    setRedoStack((prev) => [...prev, removed]);
  }, [commitTextDraft]);

  const handleRedo = useCallback(() => {
    if (committingRef.current) return;
    commitTextDraft(true);
    const currentRedo = redoRef.current;
    if (currentRedo.length === 0) return;
    const restored = currentRedo[currentRedo.length - 1]!;
    setRedoStack(currentRedo.slice(0, -1));
    setItems((prev) => [...prev, restored]);
  }, [commitTextDraft]);

  const handleClear = useCallback(() => {
    if (committingRef.current) return;
    commitTextDraft(true);
    if (itemsRef.current.length === 0) return;
    setItems([]);
    setRedoStack([]);
  }, [commitTextDraft]);

  const renderCompositeBlob = useCallback(async (): Promise<{
    readonly blob: Blob;
    readonly width: number;
    readonly height: number;
  }> => {
    commitTextDraft(true);
    const snapshotItems: readonly AnnotationItem[] = [...itemsRef.current];
    const img = imageRef.current;
    if (img === null || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
      throw new Error("Image is not ready");
    }
    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    const sourceKey = `${img.currentSrc || img.src}:${natW}x${natH}`;
    const preferredSource =
      readableSourceImgRef.current?.key === sourceKey ? readableSourceImgRef.current.img : img;

    const drawFrom = (
      sourceImg: HTMLImageElement,
    ): Promise<{ blob: Blob; width: number; height: number }> =>
      new Promise((resolve, reject) => {
        const out = document.createElement("canvas");
        out.width = natW;
        out.height = natH;
        const ctx = out.getContext("2d", { willReadFrequently: true });
        if (ctx === null) {
          reject(new Error("Canvas 2D context unavailable"));
          return;
        }
        ctx.drawImage(sourceImg, 0, 0, natW, natH);
        let sourceData: ImageData | null = null;
        if (snapshotItems.some((item) => item.type === "mosaic")) {
          try {
            sourceData = ctx.getImageData(0, 0, natW, natH);
          } catch {
            sourceData = null;
          }
        }
        for (const item of snapshotItems) {
          renderAnnotationItem(ctx, item, sourceData, natW, natH);
        }
        try {
          out.toBlob((blob) => {
            if (blob === null) reject(new Error("PNG export returned empty blob"));
            else resolve({ blob, width: natW, height: natH });
          }, "image/png");
        } catch (error) {
          reject(error);
        }
      });

    try {
      return await drawFrom(preferredSource);
    } catch (firstError) {
      const candidateSrc = img.currentSrc || src;
      if (/^(?:data|blob):/iu.test(candidateSrc)) throw firstError;
      const corsImage = await new Promise<HTMLImageElement>((resolve, reject) => {
        const reloaded = new Image();
        reloaded.crossOrigin = "anonymous";
        reloaded.onload = () => resolve(reloaded);
        reloaded.onerror = () => reject(firstError);
        reloaded.src = candidateSrc;
      });
      readableSourceImgRef.current = { key: sourceKey, img: corsImage };
      return drawFrom(corsImage);
    }
  }, [commitTextDraft, imageRef, src]);

  const handleExportError = useCallback(
    (error: unknown) => {
      const isSecurityError = error instanceof DOMException && error.name === "SecurityError";
      announceStatus(isSecurityError ? labels.toastCorsError : labels.toastExportError);
    },
    [announceStatus, labels.toastCorsError, labels.toastExportError],
  );

  const handleCopyPng = useCallback(async () => {
    try {
      // Initiate clipboard write synchronously inside the user gesture with a PNG Blob Promise
      // so Safari/WebKit retains gesture activation across async encoding.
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
      downloadPngBlob(blob, outputName, document);
      announceStatus(labels.toastSaved);
    } catch (error) {
      handleExportError(error);
    }
  }, [announceStatus, fileName, handleExportError, labels.toastSaved, renderCompositeBlob]);

  const handleCommitToComposer = useCallback(
    async (mode: "insert" | "replace") => {
      if (committingRef.current || !mountedRef.current) return;
      committingRef.current = true;
      setCommitting(true);
      setStyleOpen(false);
      // Cancel any unfinished pointer drag before snapshotting so edits stay locked while exporting.
      const hadActiveDraft = activeDraftRef.current !== null;
      drawingPointerIdRef.current = null;
      dragStartRef.current = null;
      activeDraftRef.current = null;
      if (hadActiveDraft) redrawCanvas();
      try {
        const { blob } = await renderCompositeBlob();
        if (!mountedRef.current) return;
        const outputName = buildAnnotatedFilename(fileName);
        const file = new File([blob], outputName, {
          type: "image/png",
          lastModified: Date.now(),
        });
        const callback = mode === "replace" && onReplace !== undefined ? onReplace : onInsert;
        if (callback !== undefined) {
          const accepted = await callback(file);
          if (!mountedRef.current) return;
          if (accepted !== false) {
            onClose();
            return;
          }
        }
        // Keep annotations open and offer an explicit user-gesture Copy button rather than
        // attempting a post-await clipboard write that Safari rejects outside gesture activation.
        announceStatus(labels.toastFallbackCopy, { showCopyAction: true, holdMs: 5000 });
      } catch (error) {
        if (mountedRef.current) handleExportError(error);
      } finally {
        committingRef.current = false;
        if (mountedRef.current) setCommitting(false);
      }
    },
    [
      announceStatus,
      fileName,
      handleExportError,
      labels.toastFallbackCopy,
      onClose,
      onInsert,
      onReplace,
      redrawCanvas,
      renderCompositeBlob,
    ],
  );

  // Prevent accidental lightbox dismissal right after finishing a canvas drag or when clicking the dock.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    const guardClick = (event: MouseEvent) => {
      if (event.target instanceof Node && dockWrapRef.current?.contains(event.target)) {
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
  }, [dialogRef]);

  // Keyboard shortcuts while the lightbox is open.
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const target = event.target;
      const composing = isImeGuarded(event);
      if (textDraftRef.current !== null && target === textEditorRef.current) {
        if (event.key === "Escape") {
          if (composing) {
            // Preserve the IME's own cancel handling while preventing ImageLightbox's window
            // Escape listener from dismissing the entire dialog when compositionend preceded keydown.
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
        setStyleOpen(false);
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
      if (
        mod &&
        event.key === "Enter" &&
        !event.repeat &&
        (onReplace !== undefined || onInsert !== undefined)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        void handleCommitToComposer(onReplace !== undefined ? "replace" : "insert");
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
    isImeGuarded,
    onInsert,
    onReplace,
    selectTool,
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
  }, [onInsert, onReplace]);

  const toNaturalPoint = useCallback((clientX: number, clientY: number): AnnotationPoint => {
    const canvas = canvasRef.current;
    const { width: natW, height: natH } = naturalSizeRef.current;
    if (canvas === null || natW <= 0 || natH <= 0) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const x = ((clientX - rect.left) / Math.max(1, rect.width)) * natW;
    const y = ((clientY - rect.top) / Math.max(1, rect.height)) * natH;
    return {
      x: Math.max(0, Math.min(natW, x)),
      y: Math.max(0, Math.min(natH, y)),
    };
  }, []);

  const currentStrokeWidth = useCallback((): number => {
    const preset =
      ANNOTATION_SIZE_PRESETS.find((entry) => entry.key === sizeKeyRef.current) ??
      ANNOTATION_SIZE_PRESETS[1]!;
    const { width, height } = naturalSizeRef.current;
    return scaleStrokeWidth(preset.factor, width, height);
  }, []);

  const handleCanvasPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      if (committingRef.current || toolRef.current === "view" || event.button !== 0) return;
      const activePointerId = drawingPointerIdRef.current;
      if (activePointerId !== null && activePointerId !== event.pointerId) {
        let stillCaptured = false;
        try {
          stillCaptured = event.currentTarget.hasPointerCapture(activePointerId);
        } catch {
          stillCaptured = false;
        }
        if (stillCaptured) return;
        drawingPointerIdRef.current = null;
        dragStartRef.current = null;
        activeDraftRef.current = null;
      }
      event.preventDefault();
      event.stopPropagation();
      setStyleOpen(false);
      syncCanvasRect();

      if (textDraftRef.current !== null) {
        commitTextDraft(true);
      }

      const pt = toNaturalPoint(event.clientX, event.clientY);
      const activeTool = toolRef.current;
      const strokeWidth = currentStrokeWidth();
      const activeColor = colorRef.current;

      if (activeTool === "text") {
        const canvas = canvasRef.current;
        const rect = canvas?.getBoundingClientRect();
        const natW = Math.max(1, naturalSizeRef.current.width);
        const scale = (rect?.width ?? natW) / natW;
        const fontSizeNatural = Math.max(18, Math.round(strokeWidth * 6.5));
        const isCoarsePointer =
          typeof window !== "undefined" &&
          typeof window.matchMedia === "function" &&
          window.matchMedia("(pointer: coarse)").matches;
        const minScreenFontSize = isCoarsePointer ? 16 : 14;
        const fontSizeScreen = Math.max(
          minScreenFontSize,
          Math.min(38, Math.round(fontSizeNatural * scale)),
        );
        const margin = 12;
        const minEditorWidth = 108;
        const maxLeft = Math.max(margin, window.innerWidth - minEditorWidth - margin);
        setTextValue("");
        setTextDraft({
          naturalX: pt.x,
          naturalY: pt.y,
          screenX: Math.max(margin, Math.min(maxLeft, event.clientX)),
          screenY: Math.max(
            16,
            Math.min(window.innerHeight - 130, event.clientY - fontSizeScreen * 0.45),
          ),
          fontSizeNatural,
          fontSizeScreen,
          color: activeColor,
        });
        return;
      }

      if (activeTool === "number") {
        const nextNum = nextAnnotationNumber(itemsRef.current);
        const radius = Math.max(13, Math.round(strokeWidth * 4.2));
        setItems((prev) => [
          ...prev,
          { type: "number", x: pt.x, y: pt.y, num: nextNum, color: activeColor, radius },
        ]);
        setRedoStack([]);
        lastDrawEndAtRef.current = Date.now();
        return;
      }

      if (activeTool === "mosaic" && ensureSourceSnapshot() === null) {
        setMosaicAvailable(false);
        announceStatus(labels.toastCorsError);
        return;
      }

      drawingPointerIdRef.current = event.pointerId;
      dragStartRef.current = pt;
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic pointer events in automated tests may not have an active pointer ID.
      }

      if (activeTool === "rect" || activeTool === "ellipse" || activeTool === "arrow") {
        activeDraftRef.current = {
          type: activeTool,
          x1: pt.x,
          y1: pt.y,
          x2: pt.x,
          y2: pt.y,
          color: activeColor,
          width: strokeWidth,
        };
      } else if (activeTool === "pen" || activeTool === "highlighter") {
        activeDraftRef.current = {
          type: activeTool,
          points: [pt],
          color: activeColor,
          width: strokeWidth,
        };
      } else if (activeTool === "mosaic") {
        const blockSize = Math.max(10, Math.round(strokeWidth * 3.0));
        const radius = Math.max(16, Math.round(strokeWidth * 5.2));
        activeDraftRef.current = {
          type: "mosaic",
          points: [pt],
          radius,
          blockSize,
        };
      }
      redrawCanvas();
    },
    [
      announceStatus,
      commitTextDraft,
      currentStrokeWidth,
      ensureSourceSnapshot,
      labels.toastCorsError,
      redrawCanvas,
      syncCanvasRect,
      toNaturalPoint,
    ],
  );

  const handleCanvasPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      if (
        committingRef.current ||
        drawingPointerIdRef.current !== event.pointerId ||
        activeDraftRef.current === null
      )
        return;
      event.preventDefault();
      const pt = toNaturalPoint(event.clientX, event.clientY);
      const draft = activeDraftRef.current;

      if (draft.type === "rect" || draft.type === "ellipse" || draft.type === "arrow") {
        const start = dragStartRef.current ?? { x: draft.x1, y: draft.y1 };
        const constrained = constrainDragPoint(draft.type, start, pt, event.shiftKey);
        activeDraftRef.current = { ...draft, x2: constrained.x, y2: constrained.y };
      } else if (draft.type === "pen" || draft.type === "highlighter" || draft.type === "mosaic") {
        const prev = draft.points[draft.points.length - 1];
        if (prev === undefined || Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 1.5) {
          activeDraftRef.current = { ...draft, points: [...draft.points, pt] };
        }
      }
      redrawCanvas();
    },
    [redrawCanvas, toNaturalPoint],
  );

  const finishCanvasStroke = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      if (drawingPointerIdRef.current !== event.pointerId) return;
      drawingPointerIdRef.current = null;
      dragStartRef.current = null;
      lastDrawEndAtRef.current = Date.now();
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore release errors when pointer capture was skipped.
      }
      const draft = activeDraftRef.current;
      activeDraftRef.current = null;
      if (draft === null || committingRef.current) return;

      const meaningful =
        draft.type === "rect" || draft.type === "ellipse" || draft.type === "arrow"
          ? Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1) >= 3
          : true;

      if (meaningful) {
        setItems((prev) => [...prev, draft]);
        setRedoStack([]);
      } else {
        redrawCanvas();
      }
    },
    [redrawCanvas],
  );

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

  const sizeLabelOf = (key: AnnotationSizeKey): string =>
    key === "s" ? labels.sizeSmall : key === "m" ? labels.sizeMedium : labels.sizeLarge;

  return (
    <>
      <canvas
        ref={canvasRef}
        className={css.canvas}
        data-image-annotator-canvas=""
        data-tool={tool}
        onPointerDown={handleCanvasPointerDown}
        onPointerMove={handleCanvasPointerMove}
        onPointerUp={finishCanvasStroke}
        onPointerCancel={finishCanvasStroke}
        onClick={(event) => event.stopPropagation()}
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
            fontSize: `${textDraft.fontSizeScreen}px`,
            color: textDraft.color,
          }}
          onChange={(event) => {
            setTextValue(event.target.value);
            const el = event.target;
            const availableWidth = Math.max(
              108,
              Math.min(440, window.innerWidth - textDraft.screenX - 12),
            );
            el.style.maxWidth = `${availableWidth}px`;
            el.style.width = "auto";
            el.style.width = `${Math.max(108, Math.min(availableWidth, el.scrollWidth + 14))}px`;
            el.style.height = "auto";
            el.style.height = `${Math.max(30, el.scrollHeight + 2)}px`;
          }}
          onKeyDown={handleTextEditorKeyDown}
          onBlur={() => commitTextDraft(true)}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        />
      )}

      <div
        ref={dockWrapRef}
        className={css.dockWrap}
        data-image-annotator-ui=""
        onMouseDown={(event) => event.stopPropagation()}
        onClick={(event) => event.stopPropagation()}
      >
        {styleOpen && (
          <div
            id={popoverId}
            className={css.popover}
            role="group"
            aria-label={labels.stylePopoverAria}
          >
            <div className={css.colors} role="group" aria-label={labels.colorsGroupAria}>
              {ANNOTATION_COLORS.map((hex) => (
                <button
                  key={hex}
                  type="button"
                  className={css.colorSwatch}
                  aria-label={hex}
                  aria-pressed={color === hex}
                  onClick={() => setColor(hex)}
                >
                  <span
                    className={css.colorDot}
                    style={{ backgroundColor: hex }}
                    aria-hidden="true"
                  />
                </button>
              ))}
            </div>
            <span className={css.separator} role="separator" aria-orientation="vertical" />
            <div className={css.sizes} role="group" aria-label={labels.sizesGroupAria}>
              {ANNOTATION_SIZE_PRESETS.map((preset) => {
                const label = sizeLabelOf(preset.key);
                return (
                  <button
                    key={preset.key}
                    type="button"
                    className={css.sizeBtn}
                    title={label}
                    aria-label={label}
                    aria-pressed={sizeKey === preset.key}
                    onClick={() => setSizeKey(preset.key)}
                  >
                    <span
                      className={css.sizeDot}
                      style={{ width: `${preset.dot}px`, height: `${preset.dot}px` }}
                      aria-hidden="true"
                    />
                  </button>
                );
              })}
            </div>
          </div>
        )}

        <div
          ref={toolbarRef}
          className={css.toolbar}
          role="toolbar"
          aria-label={labels.toolbarAria}
          {...({ focusgroup: "toolbar wrap" } as Record<string, string>)}
        >
          <div className={css.group} role="group" aria-label={labels.toolsGroupAria}>
            {TOOL_ORDER.map((entry) => {
              const mosaicDisabled = entry === "mosaic" && !mosaicAvailable;
              const tip = mosaicDisabled ? labels.toastCorsError : labels[entry];
              return (
                <button
                  key={entry}
                  type="button"
                  className={css.btn}
                  data-tool-btn={entry}
                  data-tip={tip}
                  title={tip}
                  aria-label={tip}
                  aria-pressed={tool === entry}
                  aria-disabled={committing || mosaicDisabled || undefined}
                  onClick={() => selectTool(entry)}
                >
                  <ToolGlyph tool={entry} />
                </button>
              );
            })}
          </div>

          <span className={css.separator} role="separator" aria-orientation="vertical" />

          <button
            type="button"
            className={clsx(css.btn, css.styleTrigger)}
            data-tip={labels.style}
            title={labels.style}
            aria-label={labels.style}
            aria-haspopup="true"
            aria-expanded={styleOpen}
            aria-controls={popoverId}
            onClick={() => setStyleOpen((open) => !open)}
          >
            <span
              className={css.swatchRing}
              style={{ backgroundColor: color }}
              aria-hidden="true"
            />
            <span
              className={css.sizeBar}
              style={{ height: `${activeSizePreset.bar}px` }}
              aria-hidden="true"
            />
          </button>

          <span className={css.separator} role="separator" aria-orientation="vertical" />

          <div className={css.group} role="group" aria-label={labels.historyGroupAria}>
            <button
              type="button"
              className={css.btn}
              data-tip={labels.undo}
              title={labels.undo}
              aria-label={labels.undo}
              aria-disabled={!canUndo}
              onClick={() => {
                if (canUndo) handleUndo();
              }}
            >
              <ActionGlyph kind="undo" />
            </button>
            <button
              type="button"
              className={css.btn}
              data-tip={labels.redo}
              title={labels.redo}
              aria-label={labels.redo}
              aria-disabled={!canRedo}
              onClick={() => {
                if (canRedo) handleRedo();
              }}
            >
              <ActionGlyph kind="redo" />
            </button>
            <button
              type="button"
              className={css.btn}
              data-tip={labels.clear}
              title={labels.clear}
              aria-label={labels.clear}
              aria-disabled={!canUndo}
              onClick={() => {
                if (canUndo) handleClear();
              }}
            >
              <ActionGlyph kind="clear" />
            </button>
          </div>

          <span className={css.separator} role="separator" aria-orientation="vertical" />

          <div className={css.group} role="group" aria-label={labels.exportGroupAria}>
            <button
              type="button"
              className={css.btn}
              data-tip={labels.copy}
              title={labels.copy}
              aria-label={labels.copy}
              onClick={() => void handleCopyPng()}
            >
              <ActionGlyph kind="copy" />
            </button>
            <button
              type="button"
              className={css.btn}
              data-tip={labels.save}
              title={labels.save}
              aria-label={labels.save}
              onClick={() => void handleSavePng()}
            >
              <ActionGlyph kind="save" />
            </button>
            {onReplace !== undefined && onInsert !== undefined && (
              <button
                type="button"
                className={css.btn}
                data-tip={labels.addAsNewTip}
                title={labels.addAsNewTip}
                aria-label={labels.addAsNewTip}
                onClick={() => void handleCommitToComposer("insert")}
              >
                <ActionGlyph kind="plus" />
              </button>
            )}
            {hasComposerAction && (
              <button
                type="button"
                className={clsx(css.btn, css.primaryBtn)}
                data-tip={primaryMode === "replace" ? labels.replaceTip : labels.insertTip}
                title={primaryMode === "replace" ? labels.replaceTip : labels.insertTip}
                onClick={() => void handleCommitToComposer(primaryMode)}
              >
                <ActionGlyph kind="check" />
                <span>{primaryMode === "replace" ? labels.replace : labels.insert}</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Live status region stays mounted outside the toolbar so screen readers announce copy/save outcomes. */}
      <div className={css.statusRegion} role="status" aria-live="polite" aria-atomic="true">
        {statusMessage.length > 0 && (
          <div className={css.statusToast}>
            <span>{statusMessage}</span>
            {statusShowCopyAction && (
              <button
                type="button"
                className={css.statusActionBtn}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => {
                  event.stopPropagation();
                  void handleCopyPng();
                }}
              >
                {labels.copy}
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
