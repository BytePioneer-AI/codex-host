/** Settled Mermaid fences with an expandable passive diagram and the original copyable source. */
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import {
  FullScreenIcon,
  MagnifierZoomInIcon,
  MagnifierZoomOutIcon,
  MaximizeIcon,
} from "@solar-icons/react/linear";
import { getCachedMermaid, renderMermaid } from "./mermaid.ts";
import type { MermaidImage } from "./mermaid.ts";
import {
  DiagramViewer,
  DiagramViewport,
  useDiagramZoom,
  type DiagramViewerLabels,
} from "./DiagramViewer.tsx";
import { UiIcon } from "../UiIcon.tsx";
import { Tooltip } from "../Tooltip.tsx";
import css from "./MermaidBlock.module.css";

const MERMAID_LOAD_MARGIN_PX = 600;
const MERMAID_SCROLL_ROOT_SELECTOR =
  "[data-conversation-scroll], [data-group-timeline-scroll], [data-textpreview-body], [data-textpreview-split-preview]";

interface SharedMermaidViewportObserver {
  readonly observer: IntersectionObserver;
  readonly callbacks: Map<Element, (visible: boolean) => void>;
}

const mermaidObserversByRoot = new WeakMap<Element, SharedMermaidViewportObserver>();
let viewportMermaidObserver: SharedMermaidViewportObserver | null = null;
const pendingPrintActivators = new Set<() => void>();
let removeBeforePrintListener: (() => void) | null = null;

function flushAllPendingForPrint(): void {
  for (const activate of [...pendingPrintActivators]) {
    activate();
  }
}

function registerPrintActivator(activate: () => void): () => void {
  pendingPrintActivators.add(activate);
  if (removeBeforePrintListener === null && typeof window !== "undefined") {
    window.addEventListener("beforeprint", flushAllPendingForPrint);
    removeBeforePrintListener = () => {
      window.removeEventListener("beforeprint", flushAllPendingForPrint);
      removeBeforePrintListener = null;
    };
  }
  return () => {
    pendingPrintActivators.delete(activate);
    if (pendingPrintActivators.size === 0) {
      removeBeforePrintListener?.();
    }
  };
}

function releaseSharedObserver(root: Element | null, shared: SharedMermaidViewportObserver): void {
  if (shared.callbacks.size !== 0) return;
  shared.observer.disconnect();
  if (root !== null) {
    if (mermaidObserversByRoot.get(root) === shared) {
      mermaidObserversByRoot.delete(root);
    }
  } else if (viewportMermaidObserver === shared) {
    viewportMermaidObserver = null;
  }
}

function observeMermaidNearViewport(
  element: Element,
  onVisibilityChange: (visible: boolean) => void,
  onForcePrint: () => void,
): () => void {
  if (typeof IntersectionObserver === "undefined") {
    onVisibilityChange(true);
    return () => {};
  }
  const root = element.closest(MERMAID_SCROLL_ROOT_SELECTOR);
  let shared = root !== null ? mermaidObserversByRoot.get(root) : viewportMermaidObserver;
  if (shared === undefined || shared === null) {
    const callbacks = new Map<Element, (visible: boolean) => void>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          callbacks.get(entry.target)?.(entry.isIntersecting);
        }
      },
      { root, rootMargin: `${MERMAID_LOAD_MARGIN_PX}px 0px` },
    );
    shared = { observer, callbacks };
    if (root !== null) mermaidObserversByRoot.set(root, shared);
    else viewportMermaidObserver = shared;
  }
  const activeShared = shared;
  const unregPrint = registerPrintActivator(() => {
    activeShared.callbacks.delete(element);
    activeShared.observer.unobserve(element);
    unregPrint();
    releaseSharedObserver(root, activeShared);
    onForcePrint();
  });
  activeShared.callbacks.set(element, onVisibilityChange);
  activeShared.observer.observe(element);
  return () => {
    unregPrint();
    activeShared.callbacks.delete(element);
    activeShared.observer.unobserve(element);
    releaseSharedObserver(root, activeShared);
  };
}

let sharedThemeObserver: MutationObserver | null = null;
const themeSubscribers = new Set<(dark: boolean) => void>();

function readDarkTheme(): boolean {
  return typeof document !== "undefined" && document.body.hasAttribute("data-ds-dark-theme");
}

function subscribeDarkTheme(listener: (dark: boolean) => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  themeSubscribers.add(listener);
  if (sharedThemeObserver === null) {
    sharedThemeObserver = new MutationObserver(() => {
      const next = readDarkTheme();
      for (const subscriber of [...themeSubscribers]) subscriber(next);
    });
    sharedThemeObserver.observe(document.body, {
      attributes: true,
      attributeFilter: ["data-ds-dark-theme"],
    });
  }
  return () => {
    themeSubscribers.delete(listener);
    if (themeSubscribers.size === 0) {
      sharedThemeObserver?.disconnect();
      sharedThemeObserver = null;
    }
  };
}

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
  const gateRef = useRef<HTMLDivElement | null>(null);
  const [dark, setDark] = useState(readDarkTheme);
  const [result, setResult] = useState<
    { code: string; dark: boolean; image?: MermaidImage } | undefined
  >(() => {
    const cached = getCachedMermaid(code, dark);
    return cached === undefined ? undefined : { code, dark, image: cached };
  });
  const [nearViewport, setNearViewport] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [forcePrint, setForcePrint] = useState(false);

  const cachedForCurrent = getCachedMermaid(code, dark);
  const current =
    result?.code === code && result.dark === dark
      ? result
      : cachedForCurrent !== undefined
        ? { code, dark, image: cachedForCurrent }
        : undefined;
  const hasImage = current?.image !== undefined;
  const active = hasImage || nearViewport || forcePrint;

  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    if (hasImage || forcePrint) return;
    const element = gateRef.current;
    if (element === null) return;
    return observeMermaidNearViewport(
      element,
      (visible) => {
        if (visible) setDark(readDarkTheme());
        setNearViewport(visible);
      },
      () => {
        setDark(readDarkTheme());
        setForcePrint(true);
      },
    );
  }, [hasImage, forcePrint]);

  useEffect(() => {
    if (!active) return;
    setDark(readDarkTheme());
    return subscribeDarkTheme(setDark);
  }, [active]);

  useEffect(() => {
    if (!active) return;
    // Match Mermaid's text budget before importing the renderer or building its DOM.
    if (code.length > 50_000) {
      setResult({ code, dark });
      return;
    }
    const cached = getCachedMermaid(code, dark);
    if (cached !== undefined) {
      setResult((prev) =>
        prev?.code === code && prev.dark === dark && prev.image === cached
          ? prev
          : { code, dark, image: cached },
      );
      return;
    }
    const controller = new AbortController();
    void renderMermaid(code, dark, { signal: controller.signal }).then(
      (image) => {
        if (!controller.signal.aborted) setResult({ code, dark, image });
      },
      () => {
        if (!controller.signal.aborted) setResult({ code, dark });
      },
    );
    return () => {
      controller.abort();
    };
  }, [code, dark, active]);

  if (current?.image === undefined) {
    return (
      <div
        ref={gateRef}
        className={css.fallback}
        data-mermaid-pending={current === undefined ? "" : undefined}
      >
        {current !== undefined && (
          <div className={css.error} role="status">
            {labels.failed}
          </div>
        )}
        {children}
      </div>
    );
  }
  const { image } = current;
  return (
    <div className={css.block} data-mermaid-block>
      <DiagramPreview
        image={image}
        labels={labels}
        onExpand={() => setExpanded(true)}
        onError={() => setResult({ code, dark })}
      />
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

function DiagramPreview({
  image,
  labels,
  onExpand,
  onError,
}: {
  readonly image: MermaidImage;
  readonly labels: MermaidLabels;
  readonly onExpand: () => void;
  readonly onError: () => void;
}): ReactNode {
  const zoom = useDiagramZoom(image, 0);
  const actions = [
    {
      label: labels.zoomOut,
      icon: MagnifierZoomOutIcon,
      onClick: zoom.zoomOut,
      disabled: zoom.atMin,
    },
    { label: labels.zoomIn, icon: MagnifierZoomInIcon, onClick: zoom.zoomIn, disabled: zoom.atMax },
    { label: labels.fit, icon: MaximizeIcon, onClick: zoom.fit },
    { label: labels.expand, icon: FullScreenIcon, onClick: onExpand },
  ];
  return (
    <>
      <div className={css.header}>
        <span className={css.title}>Mermaid</span>
        <div className={css.controls}>
          {actions.map(({ label, icon, onClick, disabled }) => (
            <Tooltip key={label} label={label} side="top" portal>
              <button type="button" aria-label={label} onClick={onClick} disabled={disabled}>
                <UiIcon icon={icon} size={17} />
              </button>
            </Tooltip>
          ))}
        </div>
      </div>
      <div
        className={css.frame}
        style={{
          aspectRatio: image.width / image.height,
          maxHeight: `min(55vh, 520px, ${image.height}px)`,
        }}
      >
        <DiagramViewport
          className={css.viewport}
          image={image}
          title={labels.diagram}
          zoom={zoom}
          onError={onError}
        />
      </div>
    </>
  );
}
