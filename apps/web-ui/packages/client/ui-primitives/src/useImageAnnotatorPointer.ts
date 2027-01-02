/**
 * Unified pointer engine for ImageAnnotator:
 * - Pan & Read dragging in "view" mode, with Space held, or with middle mouse button
 * - Two-finger touch pinch-to-zoom with per-pointer capture + window-level release cleanup
 * - Backdrop click-to-dismiss vs drag-to-pan
 * - Double-click smart zoom in "view" mode
 * - Natural-coordinate drawing, Shift shape constraints, and text/number placement at any zoom
 */
import {
  useCallback,
  useEffect,
  useRef,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
  type SetStateAction,
} from "react";
import {
  ANNOTATION_SIZE_PRESETS,
  constrainDragPoint,
  nextAnnotationNumber,
  scaleStrokeWidth,
  type AnnotationItem,
  type AnnotationPoint,
  type AnnotationSizeKey,
  type AnnotationTool,
} from "./image-annotator-core.ts";
import {
  clampPan,
  clientToImagePoint,
  computeDoubleClickTarget,
  isPointInRect,
  zoomAtAnchor,
  type StageBounds,
  type ViewportState,
  type VisualRect,
} from "./image-viewport-math.ts";

export interface TextDraftState {
  readonly naturalX: number;
  readonly naturalY: number;
  readonly screenX: number;
  readonly screenY: number;
  readonly fontSizeNatural: number;
  readonly fontSizeScreen: number;
  readonly color: string;
}

interface BackdropPressState {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  moved: boolean;
  readonly panOriginX: number;
  readonly panOriginY: number;
}

interface PinchState {
  readonly startDist: number;
  readonly startZoom: number;
  midX: number;
  midY: number;
}

export interface UseImageAnnotatorPointerOptions {
  readonly canvasRef: RefObject<HTMLCanvasElement | null>;
  readonly dialogRef?: RefObject<HTMLElement | null> | undefined;
  readonly imageRef?: RefObject<HTMLImageElement | null> | undefined;
  readonly naturalSizeRef: RefObject<{ width: number; height: number }>;
  readonly viewportRef: MutableRefObject<ViewportState>;
  readonly viewportReadyRef: RefObject<boolean>;
  readonly spacePressedRef: MutableRefObject<boolean>;
  readonly styleOpenRef: RefObject<boolean>;
  readonly committingRef: RefObject<boolean>;
  readonly toolRef: RefObject<AnnotationTool>;
  readonly colorRef: RefObject<string>;
  readonly sizeKeyRef: RefObject<AnnotationSizeKey>;
  readonly itemsRef: RefObject<readonly AnnotationItem[]>;
  readonly textDraftRef: RefObject<TextDraftState | null>;
  readonly activeDraftRef: MutableRefObject<AnnotationItem | null>;
  readonly dragStartRef: MutableRefObject<AnnotationPoint | null>;
  readonly drawingPointerIdRef: MutableRefObject<number | null>;
  readonly lastDrawEndAtRef: MutableRefObject<number>;
  readonly corsErrorMessage: string;
  readonly getStage: () => StageBounds;
  readonly getCurrentImageRect: () => VisualRect;
  readonly cancelViewportAnim: () => void;
  readonly animateViewportTo: (target: ViewportState, durationMs?: number) => void;
  readonly setStyleOpen: (open: boolean) => void;
  readonly setTextValue: (value: string) => void;
  readonly setTextDraft: Dispatch<SetStateAction<TextDraftState | null>>;
  readonly setItems: Dispatch<SetStateAction<readonly AnnotationItem[]>>;
  readonly setRedoStack: Dispatch<SetStateAction<readonly AnnotationItem[]>>;
  readonly setMosaicAvailable: (available: boolean) => void;
  readonly syncViewport: () => void;
  readonly commitTextDraft: (save: boolean) => boolean;
  readonly ensureSourceSnapshot: () => ImageData | null;
  readonly announceStatus: (message: string) => void;
  readonly redrawCanvas: () => void;
  readonly onClose: () => void;
}

export function useImageAnnotatorPointer({
  canvasRef,
  dialogRef,
  imageRef,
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
  corsErrorMessage,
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
  syncViewport,
  commitTextDraft,
  ensureSourceSnapshot,
  announceStatus,
  redrawCanvas,
  onClose,
}: UseImageAnnotatorPointerOptions): {
  readonly handleCanvasPointerDown: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
  readonly handleCanvasPointerMove: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
  readonly finishCanvasStroke: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
  readonly handleCanvasDoubleClick: (event: ReactMouseEvent<HTMLCanvasElement>) => void;
  readonly updateCanvasCursor: (clientX?: number, clientY?: number) => void;
} {
  const panningRef = useRef(false);
  const panPointerIdRef = useRef<number | null>(null);
  const panStartXRef = useRef(0);
  const panStartYRef = useRef(0);
  const panOriginXRef = useRef(0);
  const panOriginYRef = useRef(0);
  const panMovedRef = useRef(false);
  const backdropPressRef = useRef<BackdropPressState | null>(null);
  const lastPointerClientRef = useRef<{ x: number; y: number } | null>(null);
  const activeTouchPointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchStateRef = useRef<PinchState | null>(null);

  const isBrowseStageTarget = useCallback(
    (target: EventTarget | null): boolean => {
      const dialog = dialogRef?.current;
      if (dialog === null || dialog === undefined) return false;
      if (target === canvasRef.current) return false;
      if (!(target instanceof Node) || !dialog.contains(target)) return false;
      if (!(target instanceof Element)) return target === dialog;
      return (
        target.closest(
          "[data-image-annotator-ui], [data-image-annotator-text-editor], button, a, input, textarea, select, [role='button'], [role='toolbar']",
        ) === null
      );
    },
    [canvasRef, dialogRef],
  );

  const syncImageStageCursor = useCallback(
    (cursor: string | null) => {
      const img = imageRef?.current;
      if (img === null || img === undefined) return;
      if (toolRef.current === "view" && cursor !== null) {
        img.style.cursor = cursor;
      } else {
        img.style.removeProperty("cursor");
      }
    },
    [imageRef, toolRef],
  );

  const updateCanvasCursor = useCallback(
    (clientX?: number, clientY?: number) => {
      const canvas = canvasRef.current;
      if (canvas === null) return;
      if (panningRef.current) {
        canvas.dataset.cursor = "grabbing";
        syncImageStageCursor("grabbing");
        return;
      }
      if (spacePressedRef.current) {
        canvas.dataset.cursor = "grab";
        syncImageStageCursor("grab");
        return;
      }
      const pt =
        typeof clientX === "number" && typeof clientY === "number"
          ? { x: clientX, y: clientY }
          : lastPointerClientRef.current;
      const activeTool = toolRef.current;
      if (pt === null) {
        canvas.dataset.cursor =
          activeTool === "view" ? "grab" : activeTool === "text" ? "text" : "crosshair";
        syncImageStageCursor(activeTool === "view" ? "grab" : null);
        return;
      }
      const rect = getCurrentImageRect();
      const inside = isPointInRect(pt.x, pt.y, rect, activeTool === "view" ? 0 : 14);
      if (!inside) {
        canvas.dataset.cursor = "default";
        syncImageStageCursor(activeTool === "view" ? "grab" : null);
        return;
      }
      if (activeTool === "view") {
        canvas.dataset.cursor = "grab";
        syncImageStageCursor("grab");
      } else if (activeTool === "text") {
        canvas.dataset.cursor = "text";
        syncImageStageCursor(null);
      } else {
        canvas.dataset.cursor = "crosshair";
        syncImageStageCursor(null);
      }
    },
    [canvasRef, getCurrentImageRect, spacePressedRef, syncImageStageCursor, toolRef],
  );

  const toNaturalPoint = useCallback(
    (clientX: number, clientY: number): AnnotationPoint => {
      const { width: natW, height: natH } = naturalSizeRef.current;
      if (natW <= 0 || natH <= 0) return { x: 0, y: 0 };
      const rect = getCurrentImageRect();
      return clientToImagePoint(clientX, clientY, rect, natW, natH);
    },
    [getCurrentImageRect, naturalSizeRef],
  );

  const currentStrokeWidth = useCallback((): number => {
    const preset =
      ANNOTATION_SIZE_PRESETS.find((entry) => entry.key === sizeKeyRef.current) ??
      ANNOTATION_SIZE_PRESETS[1]!;
    const { width, height } = naturalSizeRef.current;
    return scaleStrokeWidth(preset.factor, width, height);
  }, [naturalSizeRef, sizeKeyRef]);

  const startPinchIfReady = useCallback(() => {
    if (activeTouchPointersRef.current.size !== 2) {
      pinchStateRef.current = null;
      return;
    }
    cancelViewportAnim();
    drawingPointerIdRef.current = null;
    dragStartRef.current = null;
    activeDraftRef.current = null;
    panningRef.current = false;
    panPointerIdRef.current = null;
    backdropPressRef.current = null;
    const [p1, p2] = Array.from(activeTouchPointersRef.current.values());
    if (p1 === undefined || p2 === undefined) return;
    pinchStateRef.current = {
      startDist: Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
      startZoom: viewportRef.current.zoom,
      midX: (p1.x + p2.x) / 2,
      midY: (p1.y + p2.y) / 2,
    };
  }, [activeDraftRef, cancelViewportAnim, dragStartRef, drawingPointerIdRef, viewportRef]);

  // Global fallback cleanup so touch pinch/pan state can never wedge if a finger lifts
  // over a toolbar/HUD button, outside the viewport, or when the window loses focus.
  useEffect(() => {
    const onWindowPointerEnd = (event: PointerEvent) => {
      // Let canvas's own finishCanvasStroke (or browse-mode dialog handler) handle stage completions.
      if (
        event.target === canvasRef.current ||
        (toolRef.current === "view" && isBrowseStageTarget(event.target))
      ) {
        return;
      }
      if (event.pointerType === "touch" && activeTouchPointersRef.current.has(event.pointerId)) {
        activeTouchPointersRef.current.delete(event.pointerId);
        if (activeTouchPointersRef.current.size === 2) {
          startPinchIfReady();
        } else {
          pinchStateRef.current = null;
        }
      }
      if (panningRef.current && panPointerIdRef.current === event.pointerId) {
        panningRef.current = false;
        panPointerIdRef.current = null;
        panMovedRef.current = false;
        updateCanvasCursor();
      }
      if (backdropPressRef.current?.pointerId === event.pointerId) {
        backdropPressRef.current = null;
      }
      if (drawingPointerIdRef.current === event.pointerId) {
        drawingPointerIdRef.current = null;
        dragStartRef.current = null;
        activeDraftRef.current = null;
        redrawCanvas();
      }
    };

    const onWindowBlur = () => {
      activeTouchPointersRef.current.clear();
      pinchStateRef.current = null;
      panningRef.current = false;
      panPointerIdRef.current = null;
      panMovedRef.current = false;
      backdropPressRef.current = null;
      spacePressedRef.current = false;
      if (drawingPointerIdRef.current !== null) {
        drawingPointerIdRef.current = null;
        dragStartRef.current = null;
        activeDraftRef.current = null;
        redrawCanvas();
      }
      updateCanvasCursor();
    };

    window.addEventListener("pointerup", onWindowPointerEnd, true);
    window.addEventListener("pointercancel", onWindowPointerEnd, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("pointerup", onWindowPointerEnd, true);
      window.removeEventListener("pointercancel", onWindowPointerEnd, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [
    activeDraftRef,
    canvasRef,
    dragStartRef,
    drawingPointerIdRef,
    isBrowseStageTarget,
    redrawCanvas,
    spacePressedRef,
    startPinchIfReady,
    toolRef,
    updateCanvasCursor,
  ]);

  const handleCanvasDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLCanvasElement>) => {
      event.stopPropagation();
      if (toolRef.current !== "view" || spacePressedRef.current || !viewportReadyRef.current) {
        return;
      }
      const rect = getCurrentImageRect();
      if (!isPointInRect(event.clientX, event.clientY, rect, 0)) return;
      event.preventDefault();
      const { width: natW, height: natH } = naturalSizeRef.current;
      if (natW <= 0 || natH <= 0) return;
      const stage = getStage();
      const target = computeDoubleClickTarget(
        viewportRef.current,
        event.clientX,
        event.clientY,
        natW,
        natH,
        stage,
      );
      animateViewportTo(target, 150);
    },
    [
      animateViewportTo,
      getCurrentImageRect,
      getStage,
      naturalSizeRef,
      spacePressedRef,
      toolRef,
      viewportReadyRef,
      viewportRef,
    ],
  );

  const handleCanvasPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      if (committingRef.current) return;
      lastPointerClientRef.current = { x: event.clientX, y: event.clientY };

      if (event.pointerType === "touch") {
        // Capture every touch pointer (including 2nd finger) so pinch termination always arrives.
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Synthetic pointer events in automated tests may not have an active pointer ID.
        }
        activeTouchPointersRef.current.set(event.pointerId, {
          x: event.clientX,
          y: event.clientY,
        });
        if (activeTouchPointersRef.current.size >= 2) {
          event.stopPropagation();
          event.preventDefault();
          drawingPointerIdRef.current = null;
          dragStartRef.current = null;
          activeDraftRef.current = null;
          panningRef.current = false;
          panPointerIdRef.current = null;
          backdropPressRef.current = null;
          if (activeTouchPointersRef.current.size === 2) {
            startPinchIfReady();
          } else {
            pinchStateRef.current = null;
          }
          redrawCanvas();
          return;
        }
      }

      const isMiddle = event.button === 1;
      const isPrimary = event.button === 0;
      if (!isPrimary && !isMiddle) return;

      event.preventDefault();
      event.stopPropagation();
      cancelViewportAnim();

      const rect = getCurrentImageRect();
      const activeTool = toolRef.current;
      const isPanGesture =
        isMiddle || (isPrimary && (activeTool === "view" || spacePressedRef.current));
      const inImageStrict = isPointInRect(event.clientX, event.clientY, rect, 0);
      const inImageDrawZone = isPointInRect(event.clientX, event.clientY, rect, 14);

      if (isPanGesture) {
        if (textDraftRef.current !== null && !commitTextDraft(true)) return;
        if (styleOpenRef.current && !inImageStrict && !isMiddle && !spacePressedRef.current) {
          setStyleOpen(false);
          return;
        }
        if (styleOpenRef.current) {
          setStyleOpen(false);
        }
        if (!inImageStrict && !isMiddle && !spacePressedRef.current) {
          backdropPressRef.current = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            moved: false,
            panOriginX: viewportRef.current.panX,
            panOriginY: viewportRef.current.panY,
          };
        } else {
          panningRef.current = true;
          panPointerIdRef.current = event.pointerId;
          panStartXRef.current = event.clientX;
          panStartYRef.current = event.clientY;
          panOriginXRef.current = viewportRef.current.panX;
          panOriginYRef.current = viewportRef.current.panY;
          panMovedRef.current = false;
          updateCanvasCursor(event.clientX, event.clientY);
        }
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Ignore synthetic pointer capture errors.
        }
        return;
      }

      // Drawing mode outside image bounds: close text/style popover first, or treat as backdrop press.
      if (!inImageDrawZone) {
        if (textDraftRef.current !== null) {
          commitTextDraft(true);
          return;
        }
        if (styleOpenRef.current) {
          setStyleOpen(false);
          return;
        }
        backdropPressRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          moved: false,
          panOriginX: viewportRef.current.panX,
          panOriginY: viewportRef.current.panY,
        };
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Ignore synthetic pointer capture errors.
        }
        return;
      }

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

      if (styleOpenRef.current) {
        setStyleOpen(false);
      }

      if (textDraftRef.current !== null && !commitTextDraft(true)) {
        return;
      }

      const pt = toNaturalPoint(event.clientX, event.clientY);
      const strokeWidth = currentStrokeWidth();
      const activeColor = colorRef.current;

      if (activeTool === "text") {
        const natW = Math.max(1, naturalSizeRef.current.width);
        const scale = viewportReadyRef.current
          ? viewportRef.current.zoom
          : (rect.width || natW) / natW;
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
            64,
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
        const nextItem: AnnotationItem = {
          type: "number",
          x: pt.x,
          y: pt.y,
          num: nextNum,
          color: activeColor,
          radius,
        };
        if (event.pointerType === "touch") {
          // Defer touch number commit until pointerup so a 2nd finger can cancel into pinch zoom.
          drawingPointerIdRef.current = event.pointerId;
          dragStartRef.current = pt;
          activeDraftRef.current = nextItem;
          redrawCanvas();
          return;
        }
        setItems((prev) => [...prev, nextItem]);
        setRedoStack([]);
        lastDrawEndAtRef.current = Date.now();
        return;
      }

      if (activeTool === "mosaic" && ensureSourceSnapshot() === null) {
        setMosaicAvailable(false);
        announceStatus(corsErrorMessage);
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
      activeDraftRef,
      announceStatus,
      cancelViewportAnim,
      colorRef,
      commitTextDraft,
      committingRef,
      corsErrorMessage,
      currentStrokeWidth,
      dragStartRef,
      drawingPointerIdRef,
      ensureSourceSnapshot,
      getCurrentImageRect,
      itemsRef,
      lastDrawEndAtRef,
      naturalSizeRef,
      redrawCanvas,
      setItems,
      setMosaicAvailable,
      setRedoStack,
      setStyleOpen,
      setTextDraft,
      setTextValue,
      spacePressedRef,
      startPinchIfReady,
      styleOpenRef,
      textDraftRef,
      toNaturalPoint,
      toolRef,
      updateCanvasCursor,
      viewportReadyRef,
      viewportRef,
    ],
  );

  const handleCanvasPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      lastPointerClientRef.current = { x: event.clientX, y: event.clientY };

      if (event.pointerType === "touch" && activeTouchPointersRef.current.has(event.pointerId)) {
        activeTouchPointersRef.current.set(event.pointerId, {
          x: event.clientX,
          y: event.clientY,
        });
        const pinch = pinchStateRef.current;
        if (
          pinch !== null &&
          activeTouchPointersRef.current.size === 2 &&
          viewportReadyRef.current
        ) {
          event.stopPropagation();
          const [p1, p2] = Array.from(activeTouchPointersRef.current.values());
          if (p1 !== undefined && p2 !== undefined) {
            const dist = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
            const midX = (p1.x + p2.x) / 2;
            const midY = (p1.y + p2.y) / 2;
            const { width: natW, height: natH } = naturalSizeRef.current;
            const stage = getStage();
            const nextZoom = pinch.startZoom * (dist / pinch.startDist);
            const current = viewportRef.current;
            viewportRef.current = zoomAtAnchor(
              {
                zoom: current.zoom,
                panX: current.panX + (midX - pinch.midX),
                panY: current.panY + (midY - pinch.midY),
              },
              nextZoom,
              midX,
              midY,
              natW,
              natH,
              stage,
            );
            pinch.midX = midX;
            pinch.midY = midY;
            syncViewport();
          }
          return;
        }
      }

      const backdropPress = backdropPressRef.current;
      if (backdropPress !== null && backdropPress.pointerId === event.pointerId) {
        const dx = event.clientX - backdropPress.startX;
        const dy = event.clientY - backdropPress.startY;
        if (Math.hypot(dx, dy) >= 4) {
          backdropPress.moved = true;
          if (viewportReadyRef.current && toolRef.current === "view") {
            const { width: natW, height: natH } = naturalSizeRef.current;
            const stage = getStage();
            const clamped = clampPan(
              backdropPress.panOriginX + dx,
              backdropPress.panOriginY + dy,
              viewportRef.current.zoom,
              natW,
              natH,
              stage,
            );
            viewportRef.current = {
              zoom: viewportRef.current.zoom,
              panX: clamped.panX,
              panY: clamped.panY,
            };
            syncViewport();
          }
        }
        return;
      }

      if (panningRef.current && panPointerIdRef.current === event.pointerId) {
        event.stopPropagation();
        const dx = event.clientX - panStartXRef.current;
        const dy = event.clientY - panStartYRef.current;
        if (Math.hypot(dx, dy) >= 3) panMovedRef.current = true;
        if (viewportReadyRef.current) {
          const { width: natW, height: natH } = naturalSizeRef.current;
          const stage = getStage();
          const clamped = clampPan(
            panOriginXRef.current + dx,
            panOriginYRef.current + dy,
            viewportRef.current.zoom,
            natW,
            natH,
            stage,
          );
          viewportRef.current = {
            zoom: viewportRef.current.zoom,
            panX: clamped.panX,
            panY: clamped.panY,
          };
          syncViewport();
        }
        return;
      }

      if (
        committingRef.current ||
        drawingPointerIdRef.current !== event.pointerId ||
        activeDraftRef.current === null
      ) {
        updateCanvasCursor(event.clientX, event.clientY);
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      const pt = toNaturalPoint(event.clientX, event.clientY);
      const draft = activeDraftRef.current;

      if (draft.type === "rect" || draft.type === "ellipse" || draft.type === "arrow") {
        const start = dragStartRef.current ?? { x: draft.x1, y: draft.y1 };
        const constrained = constrainDragPoint(
          draft.type,
          start,
          pt,
          event.shiftKey,
          naturalSizeRef.current,
        );
        activeDraftRef.current = { ...draft, x2: constrained.x, y2: constrained.y };
      } else if (draft.type === "pen" || draft.type === "highlighter" || draft.type === "mosaic") {
        const prev = draft.points[draft.points.length - 1];
        const minStep = Math.max(0.5, 1.5 / Math.max(0.25, viewportRef.current.zoom));
        if (prev === undefined || Math.hypot(pt.x - prev.x, pt.y - prev.y) >= minStep) {
          activeDraftRef.current = { ...draft, points: [...draft.points, pt] };
        }
      }
      redrawCanvas();
    },
    [
      activeDraftRef,
      committingRef,
      dragStartRef,
      drawingPointerIdRef,
      getStage,
      naturalSizeRef,
      redrawCanvas,
      syncViewport,
      toNaturalPoint,
      toolRef,
      updateCanvasCursor,
      viewportReadyRef,
      viewportRef,
    ],
  );

  const finishCanvasStroke = useCallback(
    (event: ReactPointerEvent<HTMLCanvasElement>) => {
      try {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      } catch {
        // Ignore release errors when pointer capture was skipped.
      }

      if (event.pointerType === "touch") {
        activeTouchPointersRef.current.delete(event.pointerId);
        if (activeTouchPointersRef.current.size === 2) {
          startPinchIfReady();
          return;
        }
        pinchStateRef.current = null;
      }

      const backdropPress = backdropPressRef.current;
      if (backdropPress !== null && backdropPress.pointerId === event.pointerId) {
        const shouldClose = !backdropPress.moved && event.type === "pointerup";
        backdropPressRef.current = null;
        if (shouldClose && Date.now() - lastDrawEndAtRef.current >= 260) {
          onClose();
        }
        updateCanvasCursor(event.clientX, event.clientY);
        return;
      }

      if (panningRef.current && panPointerIdRef.current === event.pointerId) {
        event.stopPropagation();
        panningRef.current = false;
        panPointerIdRef.current = null;
        if (panMovedRef.current) lastDrawEndAtRef.current = Date.now();
        panMovedRef.current = false;
        updateCanvasCursor(event.clientX, event.clientY);
        return;
      }

      if (drawingPointerIdRef.current !== event.pointerId) return;
      event.stopPropagation();
      drawingPointerIdRef.current = null;
      dragStartRef.current = null;
      lastDrawEndAtRef.current = Date.now();

      const draft = activeDraftRef.current;
      activeDraftRef.current = null;
      if (draft === null || committingRef.current) return;

      const visualZoom = Math.max(0.1, viewportRef.current.zoom);
      const meaningful =
        draft.type === "number"
          ? event.type === "pointerup"
          : draft.type === "rect" || draft.type === "ellipse" || draft.type === "arrow"
            ? Math.hypot(draft.x2 - draft.x1, draft.y2 - draft.y1) * visualZoom >= 3
            : true;

      if (meaningful) {
        setItems((prev) => [
          ...prev,
          draft.type === "number" ? { ...draft, num: nextAnnotationNumber(prev) } : draft,
        ]);
        setRedoStack([]);
      } else {
        redrawCanvas();
      }
    },
    [
      activeDraftRef,
      committingRef,
      dragStartRef,
      drawingPointerIdRef,
      lastDrawEndAtRef,
      onClose,
      redrawCanvas,
      setItems,
      setRedoStack,
      startPinchIfReady,
      updateCanvasCursor,
      viewportRef,
    ],
  );

  // In browse ("view") mode the transparent canvas sets pointer-events: none so desktop
  // right-click lands directly on the <img>. Route primary/middle/touch pan, pinch, double-click
  // zoom, and backdrop dismissal from the enclosing dialog while leaving right-click untouched.
  useEffect(() => {
    const dialog = dialogRef?.current;
    if (dialog === null || dialog === undefined) return;
    const onMouseDown = (event: MouseEvent) => {
      if (toolRef.current !== "view" || !isBrowseStageTarget(event.target)) return;
      if (event.button === 1) event.preventDefault();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (toolRef.current !== "view" || !isBrowseStageTarget(event.target)) return;
      handleCanvasPointerDown(event as unknown as ReactPointerEvent<HTMLCanvasElement>);
    };
    const onPointerMove = (event: PointerEvent) => {
      if (toolRef.current !== "view") return;
      const activeGesture =
        panningRef.current ||
        backdropPressRef.current !== null ||
        activeTouchPointersRef.current.has(event.pointerId);
      if (!activeGesture && !isBrowseStageTarget(event.target)) return;
      handleCanvasPointerMove(event as unknown as ReactPointerEvent<HTMLCanvasElement>);
    };
    const onPointerEnd = (event: PointerEvent) => {
      if (toolRef.current !== "view") return;
      const activeGesture =
        panningRef.current ||
        backdropPressRef.current !== null ||
        activeTouchPointersRef.current.has(event.pointerId);
      if (!activeGesture && !isBrowseStageTarget(event.target)) return;
      finishCanvasStroke(event as unknown as ReactPointerEvent<HTMLCanvasElement>);
    };
    const onDoubleClick = (event: MouseEvent) => {
      if (toolRef.current !== "view" || !isBrowseStageTarget(event.target)) return;
      handleCanvasDoubleClick(event as unknown as ReactMouseEvent<HTMLCanvasElement>);
    };
    dialog.addEventListener("mousedown", onMouseDown);
    dialog.addEventListener("pointerdown", onPointerDown);
    dialog.addEventListener("pointermove", onPointerMove);
    dialog.addEventListener("pointerup", onPointerEnd);
    dialog.addEventListener("pointercancel", onPointerEnd);
    dialog.addEventListener("dblclick", onDoubleClick);
    return () => {
      dialog.removeEventListener("mousedown", onMouseDown);
      dialog.removeEventListener("pointerdown", onPointerDown);
      dialog.removeEventListener("pointermove", onPointerMove);
      dialog.removeEventListener("pointerup", onPointerEnd);
      dialog.removeEventListener("pointercancel", onPointerEnd);
      dialog.removeEventListener("dblclick", onDoubleClick);
    };
  }, [
    dialogRef,
    finishCanvasStroke,
    handleCanvasDoubleClick,
    handleCanvasPointerDown,
    handleCanvasPointerMove,
    isBrowseStageTarget,
    toolRef,
  ]);

  return {
    handleCanvasPointerDown,
    handleCanvasPointerMove,
    finishCanvasStroke,
    handleCanvasDoubleClick,
    updateCanvasCursor,
  };
}
