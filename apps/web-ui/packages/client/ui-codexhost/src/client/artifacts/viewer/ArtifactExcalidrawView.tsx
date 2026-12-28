/** Interactive Excalidraw v2 whiteboard artifact viewer with drag-to-adjust, inline text edit, undo/redo, and SVG/PNG export. */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type WheelEvent as ReactWheelEvent,
} from "react";
import clsx from "clsx";
import {
  Add01Icon,
  Cancel01Icon,
  CodeIcon,
  Download01Icon,
  EyeIcon,
  FloppyDiskIcon,
  Image01Icon,
  Maximize01Icon,
  MinusSignIcon,
  PencilEdit02Icon,
  Redo02Icon,
  Undo02Icon,
} from "@hugeicons/core-free-icons";
import {
  Button,
  CodeBlock,
  SlidingTabs,
  Tooltip,
  UiIcon,
  observeComposition,
  saveExportedBlob,
  type SlidingTabOption,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ArtifactViewerMode } from "../artifacts-store.ts";
import type { ArtifactsTranslate } from "../locales.ts";
import { readIsDarkTheme, subscribeIsDarkTheme } from "./diagram-utils.ts";
import {
  computeSceneBounds,
  findTextElementForTarget,
  getElementBounds,
  hitTestExcalidrawElement,
  mountExcalidrawSvg,
  moveExcalidrawElement,
  parseExcalidrawScene,
  renderExcalidrawToSvgString,
  resolveDraggableElementId,
  serializeExcalidrawScene,
  updateExcalidrawText,
  type ExcalidrawBounds,
  type ExcalidrawFile,
} from "./excalidraw-scene.ts";
import css from "./ArtifactExcalidrawView.module.css";

export interface ArtifactExcalidrawViewProps {
  readonly artifactId: string;
  readonly title?: string | undefined;
  readonly version: number;
  readonly entryPath: string;
  readonly content: string;
  readonly mode: ArtifactViewerMode;
  readonly isDeleted?: boolean | undefined;
  readonly saving?: boolean | undefined;
  readonly onSaveContent?: ((serializedJson: string) => Promise<void> | void) | undefined;
  readonly onNotify?: ((text: string, tone?: "success") => void) | undefined;
  readonly t?: ArtifactsTranslate | undefined;
}

type ExcalidrawDisplayTab = "view" | "edit" | "source";

interface CameraState {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

interface InlineTextDraft {
  readonly elementId: string;
  readonly value: string;
  readonly worldX: number;
  readonly worldY: number;
  readonly worldW: number;
  readonly worldH: number;
}

type DragSession =
  | {
      readonly kind: "pan";
      readonly startClientX: number;
      readonly startClientY: number;
      readonly startCamX: number;
      readonly startCamY: number;
    }
  | {
      readonly kind: "element";
      readonly elementId: string;
      readonly lastClientX: number;
      readonly lastClientY: number;
      readonly baseScene: ExcalidrawFile;
      readonly moved: boolean;
    };

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const ZOOM_STEP = 0.25;
const MAX_HISTORY = 50;
const SCENE_PADDING = 40;

function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, zoom));
}

function isZhLocale(): boolean {
  if (typeof document !== "undefined") {
    const lang = document.documentElement.lang.toLowerCase();
    if (lang.startsWith("zh")) return true;
    if (lang.startsWith("en")) return false;
  }
  if (typeof navigator !== "undefined") {
    return navigator.language.toLowerCase().startsWith("zh");
  }
  return true;
}

function buildExportName(title: string | undefined, entryPath: string, ext: "svg" | "png"): string {
  const base =
    title?.trim() ||
    entryPath
      .split("/")
      .pop()
      ?.replace(/\.excalidraw(\.json)?$/iu, "") ||
    "whiteboard";
  const cleaned = base
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/gu, "-")
    .replace(/\s+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-|-$/gu, "");
  return `${(cleaned || "whiteboard").slice(0, 80)}.${ext}`;
}

async function svgStringToPngBlob(svgMarkup: string, width: number, height: number): Promise<Blob> {
  const scale = 2;
  const pixelW = Math.max(1, Math.min(8192, Math.round(width * scale)));
  const pixelH = Math.max(1, Math.min(8192, Math.round(height * scale)));
  const svgBlob = new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" });
  const objectUrl = URL.createObjectURL(svgBlob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Failed to decode SVG for PNG export"));
      el.src = objectUrl;
    });
    const canvas = document.createElement("canvas");
    canvas.width = pixelW;
    canvas.height = pixelH;
    const ctx = canvas.getContext("2d");
    if (ctx === null) throw new Error("Canvas 2D context unavailable");
    ctx.drawImage(img, 0, 0, pixelW, pixelH);
    const pngBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png"),
    );
    if (pngBlob === null) throw new Error("Failed to encode PNG");
    return pngBlob;
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function ArtifactExcalidrawView({
  artifactId,
  title,
  version,
  entryPath,
  content,
  mode,
  isDeleted = false,
  saving = false,
  onSaveContent,
  onNotify,
  t,
}: ArtifactExcalidrawViewProps): ReactNode {
  const zh = useMemo(isZhLocale, []);
  const copy = useMemo(
    () => ({
      viewTab: zh ? "查看" : "View",
      editTab: zh ? "调整布局" : "Adjust",
      sourceTab: t ? t("diagram.source") : zh ? "源码" : "Source",
      modeAria: t ? t("diagram.displayMode") : zh ? "白板显示模式" : "Whiteboard mode",
      fit: t ? t("markdown.mermaid.fit") : zh ? "适合" : "Fit",
      zoomIn: t ? t("markdown.mermaid.zoomIn") : zh ? "放大" : "Zoom in",
      zoomOut: t ? t("markdown.mermaid.zoomOut") : zh ? "缩小" : "Zoom out",
      undo: t ? t("editor.toolbar.undo") : zh ? "撤销" : "Undo",
      redo: t ? t("editor.toolbar.redo") : zh ? "重做" : "Redo",
      saveNew: zh ? "保存为新版" : "Save version",
      savingLabel: t ? t("action.saving") : zh ? "保存中..." : "Saving...",
      discard: zh ? "放弃修改" : "Discard",
      unsaved: t ? t("editor.unsaved") : zh ? "有未保存改动" : "Unsaved changes",
      exportSvg: t ? t("action.exportSvg") : zh ? "导出 SVG" : "Export SVG",
      exportPng: t ? t("action.exportPng") : zh ? "导出 PNG" : "Export PNG",
      exported: t ? t("toast.exported") : zh ? "已开始导出" : "Export started",
      exportFailed: t ? t("toast.exportFailed") : zh ? "导出失败" : "Export failed",
      parseFailed: zh ? "无法解析 Excalidraw 白板文件" : "Failed to parse Excalidraw scene",
      editHint: zh
        ? "拖拽调整元素位置（自动联动绑定文字与箭头），双击文字可直接修改"
        : "Drag shapes to adjust layout (bound labels & arrows follow), double-click text to edit",
      codeCopy: t ? t("markdown.code.copy") : zh ? "复制" : "Copy",
      codeCopied: t ? t("markdown.code.copied") : zh ? "已复制" : "Copied",
    }),
    [t, zh],
  );

  const [dark, setDark] = useState(readIsDarkTheme);
  useEffect(() => subscribeIsDarkTheme(setDark), []);

  const parsedInitial = useMemo(() => parseExcalidrawScene(content), [content]);
  const initialSerialized = useMemo(
    () => (parsedInitial.ok ? serializeExcalidrawScene(parsedInitial.scene) : content),
    [content, parsedInitial],
  );

  const [displayTab, setDisplayTab] = useState<ExcalidrawDisplayTab>(
    mode === "edit" && !isDeleted ? "edit" : "view",
  );
  const [scene, setScene] = useState<ExcalidrawFile | null>(
    parsedInitial.ok ? parsedInitial.scene : null,
  );
  const [undoStack, setUndoStack] = useState<readonly ExcalidrawFile[]>([]);
  const [redoStack, setRedoStack] = useState<readonly ExcalidrawFile[]>([]);
  const [isDirty, setIsDirty] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [textDraft, setTextDraft] = useState<InlineTextDraft | null>(null);
  const [camera, setCamera] = useState<CameraState>({ x: 0, y: 0, zoom: 1 });
  const [panning, setPanning] = useState(false);
  const [draggingElement, setDraggingElement] = useState(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const svgMountRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const compositionRef = useRef<ReturnType<typeof observeComposition> | null>(null);
  const dragRef = useRef<DragSession | null>(null);
  const cameraRef = useRef(camera);
  cameraRef.current = camera;
  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  const needsAutoFitRef = useRef(true);

  // Sync external mode changes (e.g. parent viewer toolbar Edit toggle).
  useEffect(() => {
    if (mode === "edit" && !isDeleted) {
      setDisplayTab("edit");
    } else if (mode === "read" && displayTab === "edit" && !isDirty) {
      setDisplayTab("view");
    }
  }, [displayTab, isDeleted, isDirty, mode]);

  // Reset local scene when artifact/version/source content updates externally.
  useEffect(() => {
    setScene(parsedInitial.ok ? parsedInitial.scene : null);
    setUndoStack([]);
    setRedoStack([]);
    setIsDirty(false);
    setSelectedId(null);
    setTextDraft(null);
    needsAutoFitRef.current = true;
  }, [artifactId, content, parsedInitial, version]);

  const bounds: ExcalidrawBounds = useMemo(
    () =>
      scene !== null
        ? computeSceneBounds(scene.elements, SCENE_PADDING)
        : { minX: 0, minY: 0, maxX: 640, maxY: 400, width: 640, height: 400 },
    [scene],
  );

  const fitToViewport = useCallback(
    (targetBounds: ExcalidrawBounds = bounds) => {
      const vp = viewportRef.current;
      if (vp === null) return;
      const vw = vp.clientWidth;
      const vh = vp.clientHeight;
      if (vw <= 0 || vh <= 0) return;
      const availW = Math.max(120, vw - 48);
      const availH = Math.max(120, vh - 112);
      const nextZoom = clampZoom(
        Math.min(availW / targetBounds.width, availH / targetBounds.height, 1.2),
      );
      const nextX = (vw - targetBounds.width * nextZoom) / 2 - targetBounds.minX * nextZoom;
      const nextY = (vh - 48 - targetBounds.height * nextZoom) / 2 - targetBounds.minY * nextZoom;
      setCamera({ x: nextX, y: nextY, zoom: nextZoom });
    },
    [bounds],
  );

  // Mount / update vector SVG DOM synchronously without JSX <svg> literals.
  useLayoutEffect(() => {
    const mountEl = svgMountRef.current;
    if (mountEl === null || scene === null || displayTab === "source") return;
    const mountedBounds = mountExcalidrawSvg(mountEl, scene, {
      dark,
      padding: SCENE_PADDING,
      includeBackground: false,
    });
    if (needsAutoFitRef.current) {
      needsAutoFitRef.current = false;
      fitToViewport(mountedBounds);
    }
  }, [dark, displayTab, fitToViewport, scene]);

  // Re-fit when viewport first gains non-zero dimensions.
  useEffect(() => {
    const vp = viewportRef.current;
    if (vp === null || typeof ResizeObserver === "undefined") return;
    let hadSize = vp.clientWidth > 0 && vp.clientHeight > 0;
    const observer = new ResizeObserver(() => {
      if (!hadSize && vp.clientWidth > 0 && vp.clientHeight > 0) {
        hadSize = true;
        fitToViewport();
      }
    });
    observer.observe(vp);
    return () => observer.disconnect();
  }, [fitToViewport]);

  // Attach CJK IME composition guard to inline text editor.
  useEffect(() => {
    if (textDraft === null) return;
    const el = textareaRef.current;
    if (el === null) return;
    el.focus();
    el.select();
    const guard = observeComposition(el.ownerDocument);
    compositionRef.current = guard;
    return () => {
      guard.dispose();
      if (compositionRef.current === guard) compositionRef.current = null;
    };
  }, [textDraft?.elementId]);

  const pushHistory = useCallback((prevScene: ExcalidrawFile) => {
    setUndoStack((stack) => {
      const next = [...stack, prevScene];
      return next.length > MAX_HISTORY ? next.slice(next.length - MAX_HISTORY) : next;
    });
    setRedoStack([]);
    setIsDirty(true);
  }, []);

  const handleUndo = useCallback(() => {
    setUndoStack((stack) => {
      if (stack.length === 0 || sceneRef.current === null) return stack;
      const previous = stack[stack.length - 1]!;
      const current = sceneRef.current;
      setRedoStack((redo) => [...redo, current]);
      setScene(previous);
      setIsDirty(serializeExcalidrawScene(previous) !== initialSerialized);
      setTextDraft(null);
      return stack.slice(0, -1);
    });
  }, [initialSerialized]);

  const handleRedo = useCallback(() => {
    setRedoStack((stack) => {
      if (stack.length === 0 || sceneRef.current === null) return stack;
      const next = stack[stack.length - 1]!;
      const current = sceneRef.current;
      setUndoStack((undo) => [...undo, current]);
      setScene(next);
      setIsDirty(true);
      setTextDraft(null);
      return stack.slice(0, -1);
    });
  }, []);

  const handleDiscard = useCallback(() => {
    if (!parsedInitial.ok) return;
    setScene(parsedInitial.scene);
    setUndoStack([]);
    setRedoStack([]);
    setIsDirty(false);
    setSelectedId(null);
    setTextDraft(null);
  }, [parsedInitial]);

  const handleSave = useCallback(async () => {
    if (scene === null || onSaveContent === undefined || saving) return;
    const serialized = serializeExcalidrawScene(scene);
    await onSaveContent(serialized);
  }, [onSaveContent, saving, scene]);

  const commitInlineText = useCallback(() => {
    if (textDraft === null || sceneRef.current === null) {
      setTextDraft(null);
      return;
    }
    const currentScene = sceneRef.current;
    const existing = currentScene.elements.find((el) => el.id === textDraft.elementId);
    if (existing !== undefined && (existing.text ?? "") !== textDraft.value) {
      pushHistory(currentScene);
      setScene(updateExcalidrawText(currentScene, textDraft.elementId, textDraft.value));
    }
    setTextDraft(null);
  }, [pushHistory, textDraft]);

  const clientToWorld = useCallback(
    (clientX: number, clientY: number): readonly [number, number] | null => {
      const vp = viewportRef.current;
      if (vp === null) return null;
      const rect = vp.getBoundingClientRect();
      const cam = cameraRef.current;
      return [(clientX - rect.left - cam.x) / cam.zoom, (clientY - rect.top - cam.y) / cam.zoom];
    },
    [],
  );

  const handleViewportPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.target instanceof HTMLTextAreaElement) return;
      if (textDraft !== null) commitInlineText();
      if (event.button !== 0 && event.button !== 1) return;

      const vp = viewportRef.current;
      const currentScene = sceneRef.current;
      if (vp === null || currentScene === null) return;

      const isEditMode = displayTab === "edit" && !isDeleted;
      if (isEditMode && event.button === 0) {
        const world = clientToWorld(event.clientX, event.clientY);
        if (world !== null) {
          const hit = hitTestExcalidrawElement(currentScene, world[0], world[1]);
          if (hit !== null) {
            const dragId = resolveDraggableElementId(currentScene, hit.id);
            setSelectedId(dragId);
            event.currentTarget.setPointerCapture(event.pointerId);
            dragRef.current = {
              kind: "element",
              elementId: dragId,
              lastClientX: event.clientX,
              lastClientY: event.clientY,
              baseScene: currentScene,
              moved: false,
            };
            setDraggingElement(true);
            return;
          }
          setSelectedId(null);
        }
      }

      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = {
        kind: "pan",
        startClientX: event.clientX,
        startClientY: event.clientY,
        startCamX: cameraRef.current.x,
        startCamY: cameraRef.current.y,
      };
      setPanning(true);
    },
    [clientToWorld, commitInlineText, displayTab, isDeleted, textDraft],
  );

  const handleViewportPointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const session = dragRef.current;
    if (session === null) return;

    if (session.kind === "pan") {
      const dx = event.clientX - session.startClientX;
      const dy = event.clientY - session.startClientY;
      setCamera((prev) => ({
        ...prev,
        x: session.startCamX + dx,
        y: session.startCamY + dy,
      }));
      return;
    }

    const screenDx = event.clientX - session.lastClientX;
    const screenDy = event.clientY - session.lastClientY;
    if (screenDx === 0 && screenDy === 0) return;
    const zoom = cameraRef.current.zoom;
    const worldDx = screenDx / zoom;
    const worldDy = screenDy / zoom;
    dragRef.current = {
      ...session,
      lastClientX: event.clientX,
      lastClientY: event.clientY,
      moved: true,
    };
    setScene((prev) =>
      prev !== null ? moveExcalidrawElement(prev, session.elementId, worldDx, worldDy) : prev,
    );
  }, []);

  const finishPointerDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
      const session = dragRef.current;
      dragRef.current = null;
      setPanning(false);
      setDraggingElement(false);

      if (session?.kind === "element" && session.moved) {
        pushHistory(session.baseScene);
      }
    },
    [pushHistory],
  );

  const handleViewportDoubleClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const currentScene = sceneRef.current;
      if (currentScene === null) return;

      if (displayTab !== "edit" || isDeleted) {
        fitToViewport();
        return;
      }

      const world = clientToWorld(event.clientX, event.clientY);
      if (world === null) return;
      const hit = hitTestExcalidrawElement(currentScene, world[0], world[1]);
      if (hit === null) {
        fitToViewport();
        return;
      }
      const editableText = findTextElementForTarget(currentScene, hit.id);
      if (editableText === null) return;
      const anchorEl = editableText.containerId
        ? (currentScene.elements.find((e) => e.id === editableText.containerId) ?? editableText)
        : editableText;
      const b = getElementBounds(anchorEl);
      setSelectedId(resolveDraggableElementId(currentScene, editableText.id));
      setTextDraft({
        elementId: editableText.id,
        value: editableText.text ?? "",
        worldX: b.minX,
        worldY: b.minY,
        worldW: Math.max(120, b.width),
        worldH: Math.max(36, b.height),
      });
    },
    [clientToWorld, displayTab, fitToViewport, isDeleted],
  );

  const zoomAtPoint = useCallback((nextZoomRaw: number, clientX?: number, clientY?: number) => {
    const vp = viewportRef.current;
    if (vp === null) return;
    const rect = vp.getBoundingClientRect();
    const anchorX = clientX !== undefined ? clientX - rect.left : rect.width / 2;
    const anchorY = clientY !== undefined ? clientY - rect.top : rect.height / 2;
    setCamera((prev) => {
      const nextZoom = clampZoom(nextZoomRaw);
      if (nextZoom === prev.zoom) return prev;
      const worldX = (anchorX - prev.x) / prev.zoom;
      const worldY = (anchorY - prev.y) / prev.zoom;
      return {
        zoom: nextZoom,
        x: anchorX - worldX * nextZoom,
        y: anchorY - worldY * nextZoom,
      };
    });
  }, []);

  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        const factor = Math.exp(-event.deltaY * 0.0025);
        zoomAtPoint(cameraRef.current.zoom * factor, event.clientX, event.clientY);
      } else {
        setCamera((prev) => ({
          ...prev,
          x: prev.x - event.deltaX,
          y: prev.y - event.deltaY,
        }));
      }
    },
    [zoomAtPoint],
  );

  const handleViewportKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (textDraft !== null) return;
      const isEdit = displayTab === "edit" && !isDeleted;
      const mod = event.metaKey || event.ctrlKey;

      if (isEdit && mod && event.key.toLowerCase() === "z") {
        event.preventDefault();
        if (event.shiftKey) handleRedo();
        else handleUndo();
        return;
      }
      if (isEdit && mod && event.key.toLowerCase() === "y") {
        event.preventDefault();
        handleRedo();
        return;
      }
      if (event.key === "Escape") {
        setSelectedId(null);
        return;
      }
      if (isEdit && selectedId !== null && sceneRef.current !== null) {
        const step = event.shiftKey ? 10 : 1;
        let dx = 0;
        let dy = 0;
        if (event.key === "ArrowLeft") dx = -step;
        else if (event.key === "ArrowRight") dx = step;
        else if (event.key === "ArrowUp") dy = -step;
        else if (event.key === "ArrowDown") dy = step;
        if (dx !== 0 || dy !== 0) {
          event.preventDefault();
          const prev = sceneRef.current;
          pushHistory(prev);
          setScene(moveExcalidrawElement(prev, selectedId, dx, dy));
        }
      }
    },
    [displayTab, handleRedo, handleUndo, isDeleted, pushHistory, selectedId, textDraft],
  );

  const handleExportSvg = useCallback(async () => {
    if (scene === null) return;
    try {
      const svgMarkup = renderExcalidrawToSvgString(scene, {
        dark,
        padding: SCENE_PADDING,
        includeBackground: true,
      });
      const mimeType = "image/svg+xml;charset=utf-8";
      await saveExportedBlob({
        blob: new Blob([svgMarkup], { type: mimeType }),
        fileName: buildExportName(title, entryPath, "svg"),
        mimeType,
      });
      onNotify?.(copy.exported, "success");
    } catch {
      onNotify?.(copy.exportFailed);
    }
  }, [copy.exportFailed, copy.exported, dark, entryPath, onNotify, scene, title]);

  const handleExportPng = useCallback(async () => {
    if (scene === null) return;
    try {
      const svgMarkup = renderExcalidrawToSvgString(scene, {
        dark,
        padding: SCENE_PADDING,
        includeBackground: true,
      });
      const b = computeSceneBounds(scene.elements, SCENE_PADDING);
      const blob = await svgStringToPngBlob(svgMarkup, b.width, b.height);
      await saveExportedBlob({
        blob,
        fileName: buildExportName(title, entryPath, "png"),
        mimeType: "image/png",
      });
      onNotify?.(copy.exported, "success");
    } catch {
      onNotify?.(copy.exportFailed);
    }
  }, [copy.exportFailed, copy.exported, dark, entryPath, onNotify, scene, title]);

  const tabOptions = useMemo<readonly SlidingTabOption<ExcalidrawDisplayTab>[]>(() => {
    const items: SlidingTabOption<ExcalidrawDisplayTab>[] = [
      { value: "view", label: copy.viewTab, icon: <UiIcon icon={EyeIcon} size={13} /> },
    ];
    if (!isDeleted) {
      items.push({
        value: "edit",
        label: copy.editTab,
        icon: <UiIcon icon={PencilEdit02Icon} size={13} />,
      });
    }
    items.push({
      value: "source",
      label: copy.sourceTab,
      icon: <UiIcon icon={CodeIcon} size={13} />,
    });
    return items;
  }, [copy, isDeleted]);

  const selectedBounds = useMemo(() => {
    if (selectedId === null || scene === null || displayTab !== "edit") return null;
    const el = scene.elements.find((item) => item.id === selectedId && !item.isDeleted);
    if (el === undefined) return null;
    return getElementBounds(el);
  }, [displayTab, scene, selectedId]);

  const serializedSource = useMemo(
    () => (scene !== null ? serializeExcalidrawScene(scene) : content),
    [content, scene],
  );

  return (
    <div
      className={css.stage}
      data-artifact-excalidraw-view=""
      data-excalidraw-tab={displayTab}
      data-excalidraw-dirty={isDirty ? "true" : undefined}
    >
      {displayTab === "source" ? (
        <div className={css.sourcePane}>
          <div className={css.sourceInner}>
            <CodeBlock
              code={serializedSource}
              lang="json"
              lineNumbers
              copyLabel={copy.codeCopy}
              copiedLabel={copy.codeCopied}
            />
          </div>
        </div>
      ) : !parsedInitial.ok || scene === null ? (
        <div className={css.stateBox}>
          <span>{copy.parseFailed}</span>
          {!parsedInitial.ok ? <span className={css.stateError}>{parsedInitial.error}</span> : null}
          <Button variant="outline" size="sm" onClick={() => setDisplayTab("source")}>
            {copy.sourceTab}
          </Button>
        </div>
      ) : (
        <div
          ref={viewportRef}
          tabIndex={0}
          className={clsx(
            css.canvasViewport,
            displayTab === "edit" && css.canvasViewportEdit,
            panning && css.canvasViewportPanning,
            draggingElement && css.canvasViewportDraggingElement,
          )}
          data-excalidraw-canvas=""
          onPointerDown={handleViewportPointerDown}
          onPointerMove={handleViewportPointerMove}
          onPointerUp={finishPointerDrag}
          onPointerCancel={finishPointerDrag}
          onDoubleClick={handleViewportDoubleClick}
          onWheel={handleWheel}
          onKeyDown={handleViewportKeyDown}
        >
          {displayTab === "edit" && !isDeleted ? (
            <div className={css.editHintPill} role="status">
              <span className={css.editHintDot} aria-hidden="true" />
              <span>{copy.editHint}</span>
            </div>
          ) : null}

          <div
            className={css.sceneLayer}
            style={{
              width: bounds.width,
              height: bounds.height,
              transform: `translate(${camera.x + bounds.minX * camera.zoom}px, ${camera.y + bounds.minY * camera.zoom}px) scale(${camera.zoom})`,
            }}
          >
            <div ref={svgMountRef} className={css.svgMount} />
          </div>

          {selectedBounds !== null && textDraft === null ? (
            <div
              className={css.selectionBox}
              data-excalidraw-selection=""
              style={{
                left: camera.x + selectedBounds.minX * camera.zoom - 4,
                top: camera.y + selectedBounds.minY * camera.zoom - 4,
                width: selectedBounds.width * camera.zoom + 8,
                height: selectedBounds.height * camera.zoom + 8,
              }}
            >
              <span className={clsx(css.selectionHandle, css.handleNw)} />
              <span className={clsx(css.selectionHandle, css.handleNe)} />
              <span className={clsx(css.selectionHandle, css.handleSw)} />
              <span className={clsx(css.selectionHandle, css.handleSe)} />
              <span className={css.selectionSizeTag}>
                {Math.round(selectedBounds.width)} × {Math.round(selectedBounds.height)}
              </span>
            </div>
          ) : null}

          {textDraft !== null ? (
            <div
              className={css.inlineTextWrap}
              style={{
                left: camera.x + textDraft.worldX * camera.zoom,
                top: camera.y + textDraft.worldY * camera.zoom,
                width: Math.max(140, textDraft.worldW * camera.zoom),
              }}
            >
              <textarea
                ref={textareaRef}
                className={css.inlineTextarea}
                data-excalidraw-inline-input=""
                rows={Math.max(1, textDraft.value.split("\n").length)}
                value={textDraft.value}
                onChange={(e) =>
                  setTextDraft((prev) => (prev ? { ...prev, value: e.target.value } : null))
                }
                onBlur={commitInlineText}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  const composing =
                    e.nativeEvent.isComposing ||
                    (compositionRef.current?.guards(e.nativeEvent) ?? false);
                  if (composing) return;
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setTextDraft(null);
                  } else if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    commitInlineText();
                  }
                }}
              />
            </div>
          ) : null}
        </div>
      )}

      <div className={css.dock} data-artifact-excalidraw-dock="">
        <SlidingTabs
          variant="tray"
          size="sm"
          aria-label={copy.modeAria}
          value={displayTab}
          options={tabOptions}
          onChange={(next) => {
            if (textDraft !== null) commitInlineText();
            setDisplayTab(next);
            if (next !== "edit") setSelectedId(null);
          }}
        />

        {displayTab !== "source" && scene !== null ? (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <Tooltip label={copy.zoomOut}>
              <Button
                variant="ghost"
                size="sm"
                aria-label={copy.zoomOut}
                disabled={camera.zoom <= MIN_ZOOM + 0.001}
                icon={<UiIcon icon={MinusSignIcon} size={13} />}
                onClick={() =>
                  zoomAtPoint(Math.round((camera.zoom - ZOOM_STEP) / ZOOM_STEP) * ZOOM_STEP)
                }
              />
            </Tooltip>
            <Button
              variant="ghost"
              size="sm"
              className={css.zoomPercentBtn}
              onClick={() => zoomAtPoint(1)}
            >
              {Math.round(camera.zoom * 100)}%
            </Button>
            <Tooltip label={copy.zoomIn}>
              <Button
                variant="ghost"
                size="sm"
                aria-label={copy.zoomIn}
                disabled={camera.zoom >= MAX_ZOOM - 0.001}
                icon={<UiIcon icon={Add01Icon} size={13} />}
                onClick={() =>
                  zoomAtPoint(Math.round((camera.zoom + ZOOM_STEP) / ZOOM_STEP) * ZOOM_STEP)
                }
              />
            </Tooltip>
            <Button
              variant="ghost"
              size="sm"
              icon={<UiIcon icon={Maximize01Icon} size={13} />}
              onClick={() => fitToViewport()}
            >
              {copy.fit}
            </Button>
          </>
        ) : null}

        {displayTab === "edit" && !isDeleted && scene !== null ? (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <Tooltip label={copy.undo}>
              <Button
                variant="ghost"
                size="sm"
                aria-label={copy.undo}
                disabled={undoStack.length === 0}
                icon={<UiIcon icon={Undo02Icon} size={14} />}
                onClick={handleUndo}
              />
            </Tooltip>
            <Tooltip label={copy.redo}>
              <Button
                variant="ghost"
                size="sm"
                aria-label={copy.redo}
                disabled={redoStack.length === 0}
                icon={<UiIcon icon={Redo02Icon} size={14} />}
                onClick={handleRedo}
              />
            </Tooltip>
          </>
        ) : null}

        {isDirty && !isDeleted && scene !== null ? (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <span className={css.dirtyBadge}>{copy.unsaved}</span>
            <Button
              variant="ghost"
              size="sm"
              disabled={saving}
              icon={<UiIcon icon={Cancel01Icon} size={13} />}
              onClick={handleDiscard}
            >
              {copy.discard}
            </Button>
            {onSaveContent !== undefined ? (
              <Button
                variant="primary"
                size="sm"
                disabled={saving}
                icon={<UiIcon icon={FloppyDiskIcon} size={13} />}
                onClick={() => void handleSave()}
              >
                {saving ? copy.savingLabel : copy.saveNew}
              </Button>
            ) : null}
          </>
        ) : null}

        {scene !== null ? (
          <>
            <span className={css.dockDivider} aria-hidden="true" />
            <Tooltip label={copy.exportSvg}>
              <Button
                variant="ghost"
                size="sm"
                icon={<UiIcon icon={Download01Icon} size={13} />}
                onClick={() => void handleExportSvg()}
              >
                SVG
              </Button>
            </Tooltip>
            <Tooltip label={copy.exportPng}>
              <Button
                variant="ghost"
                size="sm"
                icon={<UiIcon icon={Image01Icon} size={13} />}
                onClick={() => void handleExportPng()}
              >
                PNG
              </Button>
            </Tooltip>
          </>
        ) : null}
      </div>
    </div>
  );
}
