/** Shared Mermaid zoom and pan, with bounded PNG export in fullscreen. */
import { useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Modal } from "../Modal.tsx";
import { IconCloseOutlineRegular, IconDownloadOutlineRegular } from "../icons/index.tsx";
import { diagramPng } from "./diagram-png.ts";
import type { MermaidImage } from "./mermaid.ts";
import css from "./DiagramViewer.module.css";

export interface DiagramViewerLabels {
  readonly expand: string;
  readonly close: string;
  readonly zoomIn: string;
  readonly zoomOut: string;
  readonly fit: string;
  readonly download: string;
  readonly downloading: string;
  readonly downloadFailed: string;
}

export function DiagramViewer({
  image,
  dark,
  title,
  labels,
  onClose,
}: {
  readonly image: MermaidImage;
  readonly dark: boolean;
  readonly title: string;
  readonly labels: DiagramViewerLabels;
  readonly onClose: () => void;
}): ReactNode {
  const zoom = useDiagramZoom(image, 24);
  const mounted = useRef(true);
  const [download, setDownload] = useState<"idle" | "busy" | "failed">("idle");

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const save = async (): Promise<void> => {
    setDownload("busy");
    try {
      const blob = await diagramPng(image, dark);
      if (!mounted.current) return;
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = "mermaid-diagram.png";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // Keep the Blob alive until the browser has begun the download.
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
      setDownload("idle");
    } catch {
      if (mounted.current) setDownload("failed");
    }
  };

  return (
    <Modal open headless title={title} onClose={onClose} className={css.dialog}>
      <div className={css.toolbar}>
        <span className={css.title}>{title}</span>
        <div className={css.controls}>
          <button
            type="button"
            aria-label={labels.zoomOut}
            title={labels.zoomOut}
            disabled={zoom.atMin}
            onClick={zoom.zoomOut}
          >
            −
          </button>
          <output className={css.scale}>{Math.round(zoom.scale * 100)}%</output>
          <button
            type="button"
            aria-label={labels.zoomIn}
            title={labels.zoomIn}
            disabled={zoom.atMax}
            onClick={zoom.zoomIn}
          >
            +
          </button>
          <button type="button" onClick={zoom.fit}>
            {labels.fit}
          </button>
          <button type="button" disabled={download === "busy"} onClick={() => void save()}>
            <IconDownloadOutlineRegular size={16} />
            {download === "busy" ? labels.downloading : labels.download}
          </button>
        </div>
        <button type="button" className={css.close} aria-label={labels.close} onClick={onClose}>
          <IconCloseOutlineRegular size={18} />
        </button>
      </div>
      {download === "failed" && (
        <div className={css.error} role="alert">
          {labels.downloadFailed}
        </div>
      )}
      <DiagramViewport image={image} title={title} zoom={zoom} />
    </Modal>
  );
}

/** The card and fullscreen viewer each keep their own zoom and scroll position. */
export function useDiagramZoom(image: MermaidImage, padding: number) {
  const viewport = useRef<HTMLDivElement>(null);
  const [availableScale, setAvailableScale] = useState(1);
  const [zoom, setZoom] = useState<number | null>(null);
  const fit = Math.min(1, availableScale);
  const scale = zoom ?? fit;
  const minimum = Math.min(0.1, fit);
  const center = useRef<{ x: number; y: number } | null>(null);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const measure = () => {
      setAvailableScale(
        Math.min(
          Math.max(1, element.clientWidth - 2 * padding) / image.width,
          Math.max(1, element.clientHeight - 2 * padding) / image.height,
        ),
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [image, padding]);

  // Keep the point under the center in view, even when only one axis overflows.
  function step(next: number): void {
    const element = viewport.current;
    if (!element || next === scale) return;
    center.current = {
      x: (element.scrollLeft - (element.scrollWidth - element.clientWidth) / 2) / scale,
      y: (element.scrollTop - (element.scrollHeight - element.clientHeight) / 2) / scale,
    };
    setZoom(next);
  }

  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element || !center.current) return;
    element.scrollLeft = (element.scrollWidth - element.clientWidth) / 2 + center.current.x * scale;
    element.scrollTop =
      (element.scrollHeight - element.clientHeight) / 2 + center.current.y * scale;
    center.current = null;
  }, [scale]);

  return {
    viewport,
    scale,
    padding,
    canPan: scale > availableScale,
    atMin: scale <= minimum,
    atMax: scale >= 4,
    zoomOut: () => step(Math.max(minimum, scale / 1.25)),
    zoomIn: () => step(Math.min(4, scale * 1.25)),
    fit: () => setZoom(null),
  };
}

export function DiagramViewport({
  image,
  title,
  zoom,
  className = css.fullscreen,
  onError,
}: {
  readonly image: MermaidImage;
  readonly title: string;
  readonly zoom: ReturnType<typeof useDiagramZoom>;
  readonly className?: string;
  readonly onError?: () => void;
}): ReactNode {
  const drag = useRef<{ x: number; y: number; left: number; top: number } | undefined>(undefined);
  const { viewport, scale, padding } = zoom;
  return (
    <div
      ref={viewport}
      className={`${css.viewport} ${className}`}
      data-pannable={zoom.canPan || undefined}
      tabIndex={0}
      role="region"
      aria-label={title}
      onPointerDown={(event) => {
        if (!zoom.canPan || event.pointerType !== "mouse" || event.button !== 0) return;
        const element = event.currentTarget;
        const bounds = element.getBoundingClientRect();
        const x = event.clientX - bounds.left - element.clientLeft;
        const y = event.clientY - bounds.top - element.clientTop;
        // Leave scrollbar tracks, thumbs, and borders to the browser.
        if (x < 0 || y < 0 || x >= element.clientWidth || y >= element.clientHeight) return;
        drag.current = {
          x: event.clientX,
          y: event.clientY,
          left: element.scrollLeft,
          top: element.scrollTop,
        };
        element.setPointerCapture(event.pointerId);
        element.dataset.dragging = "true";
        event.preventDefault();
      }}
      onPointerMove={(event) => {
        if (drag.current === undefined) return;
        event.currentTarget.scrollLeft = drag.current.left + drag.current.x - event.clientX;
        event.currentTarget.scrollTop = drag.current.top + drag.current.y - event.clientY;
      }}
      onPointerUp={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId))
          event.currentTarget.releasePointerCapture(event.pointerId);
      }}
      onLostPointerCapture={(event) => {
        drag.current = undefined;
        delete event.currentTarget.dataset.dragging;
      }}
    >
      <div className={css.surface} style={{ padding }}>
        <img
          src={image.src}
          alt={title}
          onError={onError}
          draggable={false}
          className={css.image}
          style={{ width: image.width * scale, height: image.height * scale }}
        />
      </div>
    </div>
  );
}
