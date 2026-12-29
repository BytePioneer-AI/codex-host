/**
 * Self-contained offline HTML renderers for public Artifact shares:
 * - Interactive vector diagram viewer shell (.svg, .excalidraw, .mmd / .mermaid)
 * - Graceful diagram fallback pages when vector SVG is unavailable
 * - Re-exports structured data renderers, parsers, and SVG sanitizer for bundle-pack.ts
 */
import {
  renderBinaryDataCardHtml,
  renderDataArtifactHtml,
  renderStructuredTextHtml,
  type RenderDataArtifactOptions,
} from "./share-data-html.ts";
import {
  BASE_SHELL_CSS,
  MAX_INLINE_TABLE_ROWS,
  baseFileName,
  encodeRelativeHref,
  escapeHtml,
  parseDelimitedTable,
  parseXlsxWorkbook,
  sanitizeRenderedSvg,
  type ParsedTableSheet,
} from "./share-data-parsers.ts";

export {
  MAX_INLINE_TABLE_ROWS,
  parseDelimitedTable,
  parseXlsxWorkbook,
  renderDataArtifactHtml,
  sanitizeRenderedSvg,
};
export type { ParsedTableSheet, RenderDataArtifactOptions };

export interface RenderInteractiveDiagramOptions {
  readonly title: string;
  readonly formatLabel: string;
  readonly svgAssetPath?: string | undefined;
  readonly sourceAssetPath?: string | undefined;
}

/**
 * Render an offline interactive SVG viewer shell with wheel zoom (25%-400%), pointer pan,
 * double-click reset, fit-to-viewport button, and SVG + source download actions.
 */
export function renderInteractiveDiagramHtml(options: RenderInteractiveDiagramOptions): string {
  const safeTitle = escapeHtml(options.title);
  const safeFormat = escapeHtml(options.formatLabel);
  const svgPath = options.svgAssetPath ?? "diagram.svg";
  const safeSvgHref = escapeHtml(encodeRelativeHref(svgPath));
  const safeSvgName = escapeHtml(baseFileName(svgPath));
  const sourcePath =
    options.sourceAssetPath && options.sourceAssetPath !== svgPath
      ? options.sourceAssetPath
      : undefined;
  const sourceLinkHtml = sourcePath
    ? `<a class="btn" id="btn-dl-src" href="${escapeHtml(encodeRelativeHref(sourcePath))}" download="${escapeHtml(baseFileName(sourcePath))}">Download source</a>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>${BASE_SHELL_CSS}
  .stage {
    position: relative;
    flex: 1 1 auto;
    min-height: 0;
    overflow: hidden;
    cursor: grab;
    touch-action: none;
    background-color: var(--bg);
    background-image: radial-gradient(var(--canvas-grid) 1px, transparent 1px);
    background-size: 18px 18px;
  }
  .stage.dragging { cursor: grabbing; }
  .canvas-layer {
    position: absolute;
    left: 0;
    top: 0;
    transform-origin: 0 0;
    will-change: transform;
    padding: 20px;
    border-radius: 12px;
    background: var(--canvas-bg);
    border: 1px solid var(--border);
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.08);
  }
  .canvas-layer img {
    display: block;
    user-select: none;
    -webkit-user-drag: none;
    pointer-events: none;
    max-width: none;
  }
  .hint {
    position: absolute;
    right: 14px;
    bottom: 12px;
    padding: 4px 9px;
    border-radius: 999px;
    font-size: 11.5px;
    color: var(--text-muted);
    background: var(--surface);
    border: 1px solid var(--border);
    opacity: 0.88;
    pointer-events: none;
  }
</style>
</head>
<body>
<header class="topbar">
  <div class="title-group">
    <h1 title="${safeTitle}">${safeTitle}</h1>
    <span class="badge">${safeFormat}</span>
  </div>
  <div class="actions">
    <button type="button" class="btn btn-icon" id="btn-zoom-out" aria-label="Zoom out">&minus;</button>
    <span class="zoom-label" id="zoom-pct">100%</span>
    <button type="button" class="btn btn-icon" id="btn-zoom-in" aria-label="Zoom in">+</button>
    <button type="button" class="btn" id="btn-fit">Fit</button>
    <span class="sep" aria-hidden="true"></span>
    <a class="btn" id="btn-dl-svg" href="${safeSvgHref}" download="${safeSvgName}">Download SVG</a>
    ${sourceLinkHtml}
  </div>
</header>
<main class="stage" id="stage">
  <div class="canvas-layer" id="layer">
    <img id="diagram-img" src="${safeSvgHref}" alt="${safeTitle}" draggable="false">
  </div>
  <div class="hint" id="hint">Scroll to zoom · Drag to pan · Double-click to reset</div>
</main>
<script>
(function () {
  var isZh = /^zh/i.test(navigator.language || "");
  if (isZh) {
    document.getElementById("btn-fit").textContent = "适配";
    document.getElementById("btn-dl-svg").textContent = "下载 SVG";
    var srcBtn = document.getElementById("btn-dl-src");
    if (srcBtn) srcBtn.textContent = "下载源文件";
    document.getElementById("hint").textContent = "滚轮缩放 · 拖拽平移 · 双击复位";
  }

  var stage = document.getElementById("stage");
  var layer = document.getElementById("layer");
  var img = document.getElementById("diagram-img");
  var pctEl = document.getElementById("zoom-pct");
  var MIN_SCALE = 0.25;
  var MAX_SCALE = 4;
  var scale = 1;
  var tx = 0;
  var ty = 0;
  var dragging = false;
  var startX = 0;
  var startY = 0;
  var originTx = 0;
  var originTy = 0;

  function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  function applyTransform() {
    layer.style.transform = "translate3d(" + tx + "px, " + ty + "px, 0) scale(" + scale + ")";
    pctEl.textContent = Math.round(scale * 100) + "%";
  }

  function fitCanvas() {
    var sw = stage.clientWidth || 800;
    var sh = stage.clientHeight || 600;
    var lw = layer.offsetWidth || img.naturalWidth || 640;
    var lh = layer.offsetHeight || img.naturalHeight || 400;
    var pad = 40;
    var next = Math.min((sw - pad) / lw, (sh - pad) / lh, 1);
    scale = clamp(next, MIN_SCALE, MAX_SCALE);
    tx = Math.round((sw - lw * scale) / 2);
    ty = Math.round((sh - lh * scale) / 2);
    applyTransform();
  }

  function zoomAt(nextScale, clientX, clientY) {
    var clamped = clamp(nextScale, MIN_SCALE, MAX_SCALE);
    var rect = stage.getBoundingClientRect();
    var px = clientX - rect.left;
    var py = clientY - rect.top;
    var ratio = clamped / scale;
    tx = px - (px - tx) * ratio;
    ty = py - (py - ty) * ratio;
    scale = clamped;
    applyTransform();
  }

  function zoomCenter(factor) {
    var rect = stage.getBoundingClientRect();
    zoomAt(scale * factor, rect.left + rect.width / 2, rect.top + rect.height / 2);
  }

  stage.addEventListener("wheel", function (e) {
    e.preventDefault();
    var factor = e.deltaY < 0 ? 1.14 : 1 / 1.14;
    zoomAt(scale * factor, e.clientX, e.clientY);
  }, { passive: false });

  stage.addEventListener("pointerdown", function (e) {
    if (e.button !== 0) return;
    dragging = true;
    startX = e.clientX;
    startY = e.clientY;
    originTx = tx;
    originTy = ty;
    stage.classList.add("dragging");
    if (stage.setPointerCapture) stage.setPointerCapture(e.pointerId);
  });

  stage.addEventListener("pointermove", function (e) {
    if (!dragging) return;
    tx = originTx + (e.clientX - startX);
    ty = originTy + (e.clientY - startY);
    applyTransform();
  });

  function stopDrag(e) {
    if (!dragging) return;
    dragging = false;
    stage.classList.remove("dragging");
    if (e && stage.releasePointerCapture) {
      try { stage.releasePointerCapture(e.pointerId); } catch (_) {}
    }
  }
  stage.addEventListener("pointerup", stopDrag);
  stage.addEventListener("pointercancel", stopDrag);
  stage.addEventListener("dblclick", fitCanvas);

  document.getElementById("btn-zoom-in").addEventListener("click", function () { zoomCenter(1.25); });
  document.getElementById("btn-zoom-out").addEventListener("click", function () { zoomCenter(0.8); });
  document.getElementById("btn-fit").addEventListener("click", fitCanvas);

  window.addEventListener("keydown", function (e) {
    if (e.key === "+" || e.key === "=") zoomCenter(1.2);
    else if (e.key === "-") zoomCenter(0.83);
    else if (e.key === "0") fitCanvas();
  });

  if (img.complete && img.naturalWidth > 0) fitCanvas();
  else img.addEventListener("load", fitCanvas);
})();
</script>
</body>
</html>
`;
}

export interface RenderDiagramFallbackOptions {
  readonly title: string;
  readonly assetPath: string;
  readonly formatLabel: string;
  readonly mediaType: string;
  readonly byteLength: number;
  readonly textSource?: string | undefined;
}

/**
 * Graceful fallback page when a diagram artifact (.excalidraw / .mmd) is shared without a
 * pre-rendered vector SVG. Never throws; always provides original file download.
 */
export function renderDiagramFallbackHtml(options: RenderDiagramFallbackOptions): string {
  if (options.textSource !== undefined) {
    return renderStructuredTextHtml({
      title: options.title,
      formatLabel: options.formatLabel,
      assetPath: options.assetPath,
      text: options.textSource,
      byteLength: options.byteLength,
      notice:
        "Vector preview was not generated for this share. You can inspect the source below or download the original file.",
    });
  }
  return renderBinaryDataCardHtml({
    title: options.title,
    formatLabel: options.formatLabel,
    assetPath: options.assetPath,
    mediaType: options.mediaType,
    byteLength: options.byteLength,
    description:
      "Vector preview is unavailable for this diagram share. Download the original file to open it locally.",
  });
}
