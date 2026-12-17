/**
 * Lazy-loaded inline image annotator overlay mounted inside ImageLightbox / GroupImageLightbox.
 * Provides drawing, text, numbered step badges, mosaic redaction, undo/redo, copy/save PNG,
 * and one-click insert/replace back into the active composer.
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
  probeImagePixelReadable,
  readImagePixels,
} from "./image-annotator-export.ts";
import { ImageAnnotatorToolbar } from "./ImageAnnotatorToolbar.tsx";
import { useImageAnnotatorPointer, type TextDraftState } from "./useImageAnnotatorPointer.ts";
import { useImageAnnotatorShortcuts } from "./useImageAnnotatorShortcuts.ts";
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
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const styleTriggerRef = useRef<HTMLButtonElement | null>(null);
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

    // Use a 1x1 canvas probe on open; full-resolution RGBA pixels are read lazily on first Mosaic stroke.
    if (probeImagePixelReadable(img)) {
      readableSourceImgRef.current = { key, img };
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

  const renderCompositeBlob = useCallback(async () => {
    if (!commitTextDraft(true)) {
      throw new Error("TEXT_TOO_TALL");
    }
    const snapshotItems: readonly AnnotationItem[] = [...itemsRef.current];
    const img = imageRef.current;
    if (img === null || !img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
      throw new Error("Image is not ready");
    }
    const sourceKey = `${img.currentSrc || img.src}:${img.naturalWidth}x${img.naturalHeight}`;
    const readableSource =
      readableSourceImgRef.current?.key === sourceKey ? readableSourceImgRef.current.img : null;
    return exportCompositePng({
      img,
      fallbackSrc: src,
      readableSource,
      items: snapshotItems,
      onCorsImageLoaded: (corsImage) => {
        readableSourceImgRef.current = { key: sourceKey, img: corsImage };
      },
    });
  }, [commitTextDraft, imageRef, src]);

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

  useImageAnnotatorShortcuts({
    dialogRef,
    dockWrapRef,
    toolbarRef,
    popoverRef,
    styleTriggerRef,
    textEditorRef,
    textDraftRef,
    styleOpenRef,
    lastDrawEndAtRef,
    hasInsert: onInsert !== undefined,
    hasReplace: onReplace !== undefined,
    isImeGuarded,
    setStyleOpen,
    commitTextDraft,
    selectTool,
    handleUndo,
    handleRedo,
    handleCopyPng,
    handleCommitToComposer,
  });

  const { handleCanvasPointerDown, handleCanvasPointerMove, finishCanvasStroke } =
    useImageAnnotatorPointer({
      canvasRef,
      naturalSizeRef,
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
      setStyleOpen,
      setTextValue,
      setTextDraft,
      setItems,
      setRedoStack,
      setMosaicAvailable,
      syncCanvasRect,
      commitTextDraft,
      ensureSourceSnapshot,
      announceStatus,
      redrawCanvas,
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
