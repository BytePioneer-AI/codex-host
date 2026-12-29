/** Passive SVG/Mermaid image helpers and theme observer for ArtifactDiagramView. */
import type { MermaidImage } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ZoomLabels } from "@deepseek-ai/dsh-client-ui-sidebar-documentpreview/zoom";
import type { ArtifactsTranslate } from "../locales.ts";

export function readIsDarkTheme(): boolean {
  return typeof document !== "undefined" && document.body.hasAttribute("data-ds-dark-theme");
}

export function subscribeIsDarkTheme(listener: (dark: boolean) => void): () => void {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") {
    return () => {};
  }
  const observer = new MutationObserver(() => {
    listener(readIsDarkTheme());
  });
  observer.observe(document.body, {
    attributes: true,
    attributeFilter: ["data-ds-dark-theme"],
  });
  return () => observer.disconnect();
}

export function isSvgDiagramPath(path: string, mediaType?: string): boolean {
  return (
    path.toLowerCase().endsWith(".svg") ||
    (mediaType !== undefined && mediaType.toLowerCase().includes("svg"))
  );
}

function extractSvgDimensionsFromMarkup(rawSvg: string): { width: number; height: number } | null {
  const openTag = /<svg\b[^>]*>/iu.exec(rawSvg)?.[0];
  if (!openTag) return null;
  const viewBoxMatch = /\bviewBox\s*=\s*["']([^"']+)["']/iu.exec(openTag);
  if (viewBoxMatch?.[1]) {
    const parts = viewBoxMatch[1]
      .trim()
      .split(/[\s,]+/u)
      .map(Number);
    const w = parts[2];
    const h = parts[3];
    if (
      w !== undefined &&
      h !== undefined &&
      Number.isFinite(w) &&
      Number.isFinite(h) &&
      w > 0 &&
      h > 0
    ) {
      return { width: w, height: h };
    }
  }
  const wMatch = /\bwidth\s*=\s*["']([\d.]+)/iu.exec(openTag);
  const hMatch = /\bheight\s*=\s*["']([\d.]+)/iu.exec(openTag);
  const w = Number.parseFloat(wMatch?.[1] ?? "");
  const h = Number.parseFloat(hMatch?.[1] ?? "");
  if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
    return { width: w, height: h };
  }
  return null;
}

/**
 * Convert raw untrusted SVG text into a passive `<img>` Data URL with inferred intrinsic dimensions.
 * Never mounts untrusted SVG markup into the host DOM.
 */
export function buildPassiveSvgImage(rawSvg: string): MermaidImage | null {
  const trimmed = rawSvg.trim();
  if (trimmed.length === 0) return null;
  let width = 800;
  let height = 520;
  if (typeof DOMParser !== "undefined") {
    try {
      const parsed = new DOMParser().parseFromString(trimmed, "image/svg+xml");
      const svgEl = parsed.documentElement;
      if (svgEl.localName.toLowerCase() !== "svg") return null;
      const viewBox = svgEl
        .getAttribute("viewBox")
        ?.trim()
        .split(/[\s,]+/u)
        .map(Number);
      const vbW = viewBox?.[2];
      const vbH = viewBox?.[3];
      const attrW = Number.parseFloat(svgEl.getAttribute("width") ?? "");
      const attrH = Number.parseFloat(svgEl.getAttribute("height") ?? "");
      if (
        vbW !== undefined &&
        vbH !== undefined &&
        Number.isFinite(vbW) &&
        Number.isFinite(vbH) &&
        vbW > 0 &&
        vbH > 0
      ) {
        width = vbW;
        height = vbH;
      } else if (Number.isFinite(attrW) && Number.isFinite(attrH) && attrW > 0 && attrH > 0) {
        width = attrW;
        height = attrH;
      }
    } catch {
      return null;
    }
  } else {
    const dims = extractSvgDimensionsFromMarkup(trimmed);
    if (dims === null && !/<svg\b/iu.test(trimmed)) return null;
    if (dims !== null) {
      width = dims.width;
      height = dims.height;
    }
  }
  return {
    src: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(trimmed)}`,
    width,
    height,
  };
}

export function buildDiagramZoomLabels(t: ArtifactsTranslate): ZoomLabels {
  return {
    controls: t("diagram.zoomControls"),
    menu: t("diagram.zoomMenu"),
    out: t("markdown.mermaid.zoomOut"),
    into: t("markdown.mermaid.zoomIn"),
    fitWidth: t("markdown.mermaid.fit"),
    value: (percent) => `${percent}%`,
  };
}
