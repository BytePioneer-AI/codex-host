/** Settled Mermaid fences with an expandable passive diagram and the original copyable source. */
import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import { renderMermaid } from "./mermaid.ts";
import type { MermaidImage } from "./mermaid.ts";
import { DiagramViewer, type DiagramViewerLabels } from "./DiagramViewer.tsx";
import { Tooltip } from "../Tooltip.tsx";
import css from "./MermaidBlock.module.css";

export interface MermaidLabels extends DiagramViewerLabels {
  readonly diagram: string;
  readonly source: string;
  readonly failed: string;
}

const defaultLabels: MermaidLabels = {
  expand: "View fullscreen",
  close: "Close",
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  fit: "Fit to window",
  download: "Download PNG",
  downloading: "Exporting…",
  downloadFailed: "Unable to export PNG. Please try again.",
  diagram: "Mermaid diagram",
  source: "View source",
  failed: "Unable to display diagram. Source is shown below.",
};

export function MermaidBlock({
  code,
  labels = defaultLabels,
  children,
}: {
  readonly code: string;
  readonly labels?: MermaidLabels | undefined;
  readonly children: ReactNode;
}): ReactNode {
  const [expanded, setExpanded] = useState(false);
  const [dark, setDark] = useState(
    () => typeof document !== "undefined" && document.body.hasAttribute("data-ds-dark-theme"),
  );
  const [result, setResult] = useState<{
    code: string;
    dark: boolean;
    image?: MermaidImage;
  }>();

  useEffect(() => {
    const observer = new MutationObserver(() => {
      setDark(document.body.hasAttribute("data-ds-dark-theme"));
    });
    observer.observe(document.body, { attributes: true, attributeFilter: ["data-ds-dark-theme"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let active = true;
    // Match Mermaid's text budget before importing the renderer or building its DOM.
    if (code.length > 50_000) {
      setResult({ code, dark });
      return;
    }
    void renderMermaid(code, dark).then(
      (image) => {
        if (active) setResult({ code, dark, image });
      },
      () => {
        if (active) setResult({ code, dark });
      },
    );
    return () => {
      active = false;
    };
  }, [code, dark]);

  const current = result?.code === code && result.dark === dark ? result : undefined;
  if (current?.image === undefined) {
    return (
      <>
        {current !== undefined && (
          <div className={css.error} role="status">
            {labels.failed}
          </div>
        )}
        {children}
      </>
    );
  }
  const { image } = current;
  return (
    <div className={css.block} data-mermaid-block>
      <div className={css.header}>
        <span className={css.title}>Mermaid</span>
        <Tooltip label={labels.expand} side="top" portal>
          <button
            type="button"
            className={css.expand}
            aria-label={labels.expand}
            onClick={() => setExpanded(true)}
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              aria-hidden="true"
            >
              <path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5" />
            </svg>
          </button>
        </Tooltip>
      </div>
      <div className={css.viewport} tabIndex={0} role="region" aria-label={labels.diagram}>
        <img
          className={css.image}
          src={image.src}
          alt={labels.diagram}
          width={image.width}
          height={image.height}
          onError={() => setResult({ code, dark })}
        />
      </div>
      {expanded && (
        <DiagramViewer
          key={image.src}
          image={image}
          dark={dark}
          title={labels.diagram}
          labels={labels}
          onClose={() => setExpanded(false)}
        />
      )}
      <details className={css.source}>
        <summary>{labels.source}</summary>
        {children}
      </details>
    </div>
  );
}
