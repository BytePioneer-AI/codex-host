/** Full-window viewing of a passive Mermaid image with bounded PNG export. */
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
  const viewport = useRef<HTMLDivElement>(null);
  const mounted = useRef(true);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | undefined>(undefined);
  const [fit, setFit] = useState(1);
  const [zoom, setZoom] = useState<number | null>(null);
  const [download, setDownload] = useState<"idle" | "busy" | "failed">("idle");
  const scale = zoom ?? fit;
  const minimum = Math.min(0.1, fit);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useLayoutEffect(() => {
    const element = viewport.current;
    if (element === null) return;
    const observer = new ResizeObserver(() => {
      setFit(
        Math.min(
          1,
          Math.max(1, element.clientWidth - 48) / image.width,
          Math.max(1, element.clientHeight - 48) / image.height,
        ),
      );
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [image]);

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
            disabled={scale <= minimum}
            onClick={() => setZoom(Math.max(minimum, scale / 1.25))}
          >
            −
          </button>
          <output className={css.scale}>{Math.round(scale * 100)}%</output>
          <button
            type="button"
            aria-label={labels.zoomIn}
            title={labels.zoomIn}
            disabled={scale >= 4}
            onClick={() => setZoom(Math.min(4, scale * 1.25))}
          >
            +
          </button>
          <button type="button" onClick={() => setZoom(null)}>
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
      <div
        ref={viewport}
        className={css.viewport}
        tabIndex={0}
        role="region"
        aria-label={title}
        onPointerDown={(event) => {
          if (event.pointerType !== "mouse" || event.button !== 0) return;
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
        <div className={css.surface}>
          <img
            src={image.src}
            alt={title}
            draggable={false}
            className={css.image}
            style={{ width: image.width * scale, height: image.height * scale }}
          />
        </div>
      </div>
    </Modal>
  );
}
