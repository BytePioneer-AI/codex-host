/** Pointer capture, drawing, Shift constraint, and text/number placement handlers. */
import {
  useCallback,
  type Dispatch,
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

export interface TextDraftState {
  readonly naturalX: number;
  readonly naturalY: number;
  readonly screenX: number;
  readonly screenY: number;
  readonly fontSizeNatural: number;
  readonly fontSizeScreen: number;
  readonly color: string;
}

export interface UseImageAnnotatorPointerOptions {
  readonly canvasRef: RefObject<HTMLCanvasElement | null>;
  readonly naturalSizeRef: RefObject<{ width: number; height: number }>;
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
  readonly setStyleOpen: (open: boolean) => void;
  readonly setTextValue: (value: string) => void;
  readonly setTextDraft: Dispatch<SetStateAction<TextDraftState | null>>;
  readonly setItems: Dispatch<SetStateAction<readonly AnnotationItem[]>>;
  readonly setRedoStack: Dispatch<SetStateAction<readonly AnnotationItem[]>>;
  readonly setMosaicAvailable: (available: boolean) => void;
  readonly syncCanvasRect: () => void;
  readonly commitTextDraft: (save: boolean) => boolean;
  readonly ensureSourceSnapshot: () => ImageData | null;
  readonly announceStatus: (message: string) => void;
  readonly redrawCanvas: () => void;
}

export function useImageAnnotatorPointer({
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
  corsErrorMessage,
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
}: UseImageAnnotatorPointerOptions): {
  readonly handleCanvasPointerDown: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
  readonly handleCanvasPointerMove: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
  readonly finishCanvasStroke: (event: ReactPointerEvent<HTMLCanvasElement>) => void;
} {
  const toNaturalPoint = useCallback(
    (clientX: number, clientY: number): AnnotationPoint => {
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
    },
    [canvasRef, naturalSizeRef],
  );

  const currentStrokeWidth = useCallback((): number => {
    const preset =
      ANNOTATION_SIZE_PRESETS.find((entry) => entry.key === sizeKeyRef.current) ??
      ANNOTATION_SIZE_PRESETS[1]!;
    const { width, height } = naturalSizeRef.current;
    return scaleStrokeWidth(preset.factor, width, height);
  }, [naturalSizeRef, sizeKeyRef]);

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

      if (textDraftRef.current !== null && !commitTextDraft(true)) {
        return;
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
      canvasRef,
      colorRef,
      commitTextDraft,
      committingRef,
      corsErrorMessage,
      currentStrokeWidth,
      dragStartRef,
      drawingPointerIdRef,
      ensureSourceSnapshot,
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
      syncCanvasRect,
      textDraftRef,
      toNaturalPoint,
      toolRef,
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
        if (prev === undefined || Math.hypot(pt.x - prev.x, pt.y - prev.y) >= 1.5) {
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
      naturalSizeRef,
      redrawCanvas,
      toNaturalPoint,
    ],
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
    [
      activeDraftRef,
      committingRef,
      dragStartRef,
      drawingPointerIdRef,
      lastDrawEndAtRef,
      redrawCanvas,
      setItems,
      setRedoStack,
    ],
  );

  return {
    handleCanvasPointerDown,
    handleCanvasPointerMove,
    finishCanvasStroke,
  };
}
