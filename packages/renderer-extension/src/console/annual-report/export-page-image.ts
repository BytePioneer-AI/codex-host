import { RECEIPT_GITHUB_LABEL, RECEIPT_GITHUB_OCTOCAT_PATH } from "../receipt-image.js";
import annualReportCss from "./annual-report.css";
import type { AnnualReportPageId, AnnualReportTheme } from "./model.js";

const XHTML_NS = "http://www.w3.org/1999/xhtml";
const SVG_NS = "http://www.w3.org/2000/svg";
const EXPORT_TIMEOUT_MS = 4_000;
const MOBILE_BREAKPOINT_PX = 560;
const FALLBACK_BRAND_FOOTER_HEIGHT_PX = 36;

export interface CaptureAnnualPagePngOptions {
  readonly document: Document;
  readonly pageElement: HTMLElement;
  readonly theme: AnnualReportTheme;
  readonly scale?: number;
  readonly fallback: () => Promise<Blob>;
}

/** Sanitizes filenames for individual exported scrapbook pages. */
export function annualReportPageFileName(
  year: number,
  pageNumber: number,
  pageId: AnnualReportPageId,
  theme: AnnualReportTheme,
): string {
  const num = String(pageNumber).padStart(2, "0");
  const suffix = theme === "night" ? "-night" : "";
  return `codexhost-annual-${year}-p${num}-${pageId}${suffix}.png`;
}

function utf8ToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function createExportBrandFooter(document: Document): HTMLElement {
  const footer = document.createElementNS(XHTML_NS, "footer") as unknown as HTMLElement;
  footer.setAttribute("class", "ar-page-brand");
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "13");
  svg.setAttribute("height", "13");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "ar-page-brand__icon");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute("d", RECEIPT_GITHUB_OCTOCAT_PATH);
  svg.append(path);
  const label = document.createElementNS(XHTML_NS, "span");
  label.textContent = RECEIPT_GITHUB_LABEL;
  footer.append(svg, label);
  return footer;
}

/**
 * Computes CSS for the self-contained `<svg>` export. Inside `<svg width="452">`, browsers evaluate
 * `@media (max-width: 560px)` against the SVG's own width rather than the host window, which would
 * unexpectedly stack desktop 2-column grids and clip the bottom of the card. Neutralize that media
 * query whenever the live page was rendered in desktop layout.
 */
export function buildAnnualPageExportCss(
  rawCss: string,
  width: number,
  isCompactViewport: boolean,
): string {
  const scopedCss = isCompactViewport
    ? rawCss
    : rawCss.replaceAll(`@media (max-width: ${MOBILE_BREAKPOINT_PX}px)`, "@media (max-width: 0px)");
  const exportOverrides = `
    html, body { margin: 0; padding: 0; background: transparent; }
    .ar-shell.ar-export-root {
      width: ${width}px;
      max-width: none;
      max-height: none;
      overflow: visible;
      padding: 0;
      margin: 0;
      gap: 0;
    }
    .ar-paper-frame.ar-export-frame {
      width: ${width}px;
      max-width: none;
      max-height: none;
      overflow: hidden;
      border: 0;
      border-radius: 18px;
      box-shadow: none;
    }
    .ar-paper-frame.ar-export-frame > .ar-page {
      width: ${width}px;
      box-sizing: border-box;
    }
  `;
  return `${scopedCss}\n${exportOverrides}`.replaceAll("]]>", "]]]]><![CDATA[>");
}

function measureVisualContentHeight(pageElement: HTMLElement, rect: DOMRect): number {
  let maxBottomOffset = Math.max(pageElement.scrollHeight, rect.height);
  if (rect.height > 0) {
    const descendants = pageElement.querySelectorAll<HTMLElement | SVGElement>("*");
    for (const node of descendants) {
      const childRect = node.getBoundingClientRect();
      if (childRect.width <= 0 && childRect.height <= 0) continue;
      const bottomOffset = childRect.bottom - rect.top;
      if (bottomOffset > maxBottomOffset) maxBottomOffset = bottomOffset;
    }
  }
  return Math.ceil(maxBottomOffset);
}

/**
 * Renders the currently visible vertical scrapbook page (`.ar-page`) at 2x resolution into a PNG
 * Blob via an offline self-contained SVG `<foreignObject>` (zero external URLs/fonts).
 * Falls back cleanly to the pure Canvas 2D poster renderer in restricted environments (e.g. JSDOM).
 */
export async function captureAnnualPagePngBlob(
  options: CaptureAnnualPagePngOptions,
): Promise<Blob> {
  const { document, pageElement, theme, fallback } = options;
  const scale = options.scale ?? 2;
  const view = document.defaultView ?? globalThis.window;

  if (
    typeof XMLSerializer === "undefined" ||
    typeof view?.Image !== "function" ||
    typeof TextEncoder === "undefined" ||
    typeof btoa !== "function"
  ) {
    return fallback();
  }

  try {
    const rect = pageElement.getBoundingClientRect();
    const isCompactViewport =
      typeof view.innerWidth === "number" && view.innerWidth > 0
        ? view.innerWidth <= MOBILE_BREAKPOINT_PX
        : rect.width > 0 && rect.width <= 400;
    const width = rect.width > 0 ? Math.max(320, Math.min(540, Math.ceil(rect.width))) : 452;

    const clonedPage = pageElement.cloneNode(true) as HTMLElement;
    const hasBrandFooter = clonedPage.querySelector(".ar-page-brand") !== null;
    if (!hasBrandFooter) {
      clonedPage.append(createExportBrandFooter(document));
    }

    const baseHeight = measureVisualContentHeight(pageElement, rect);
    const height = Math.max(
      360,
      baseHeight + (hasBrandFooter ? 8 : FALLBACK_BRAND_FOOTER_HEIGHT_PX + 8),
    );
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return fallback();
    }

    const wrapper = document.createElementNS(XHTML_NS, "div");
    wrapper.setAttribute("class", "ar-shell is-story ar-export-root");
    wrapper.setAttribute("data-ar-theme", theme);

    const frame = document.createElementNS(XHTML_NS, "div");
    frame.setAttribute("class", "ar-paper-frame ar-paper-frame--story ar-export-frame");
    frame.append(clonedPage);
    wrapper.append(frame);

    const serializedHtml = new XMLSerializer().serializeToString(wrapper);
    const safeCss = buildAnnualPageExportCss(annualReportCss, width, isCompactViewport);
    const svgMarkup = [
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
      `<style><![CDATA[${safeCss}]]></style>`,
      `<foreignObject x="0" y="0" width="${width}" height="${height}">${serializedHtml}</foreignObject>`,
      `</svg>`,
    ].join("");

    const dataUrl = `data:image/svg+xml;base64,${utf8ToBase64(svgMarkup)}`;
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new view.Image();
      const timer = view.setTimeout(() => {
        img.onload = null;
        img.onerror = null;
        reject(new Error("Page PNG image decode timed out"));
      }, EXPORT_TIMEOUT_MS);
      img.onload = () => {
        view.clearTimeout(timer);
        resolve(img);
      };
      img.onerror = () => {
        view.clearTimeout(timer);
        reject(new Error("Page PNG image decode failed"));
      };
      img.src = dataUrl;
    });

    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) return fallback();
    ctx.scale(scale, scale);
    ctx.drawImage(image, 0, 0, width, height);

    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob((out) => resolve(out), "image/png");
      } catch {
        resolve(null);
      }
    });
    if (!blob || blob.size === 0) return fallback();
    return blob;
  } catch {
    return fallback();
  }
}
