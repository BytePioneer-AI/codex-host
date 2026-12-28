/**
 * Selectable PDF text overlay built directly on PDF.js's core `TextLayer`.
 *
 * Unlike `pdfjs-dist/web/pdf_viewer.mjs`'s `TextLayerBuilder`, whose global
 * `selectionchange` and `keyup` handlers unconditionally re-append `endOfContent`
 * and clear inline styles on every rendered page during unrelated typing elsewhere
 * in the app, this controller tracks only layers whose selection state was
 * actually touched and exits in O(1) with zero DOM writes when the selection
 * lies outside PDF text layers.
 */
import { normalizeUnicode, stopEvent, TextLayer } from "pdfjs-dist";
import type { PdfTextTask, RenderPdfText } from "./document.ts";

interface SelectionRegistry {
  readonly layers: Map<HTMLDivElement, HTMLDivElement>;
  readonly dirty: Set<HTMLDivElement>;
  readonly previewRoots: Map<Element, number>;
  unrootedCount: number;
  readonly dispose: () => void;
  isPointerDown: boolean;
  isFirefoxOrModernChromium: boolean | undefined;
  prevRange: Range | undefined;
}

const registries = new WeakMap<Document, SelectionRegistry>();

function elementOf(node: Node | null): Element | null {
  if (node === null) return null;
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

function closestTextLayer(node: Node | null): HTMLDivElement | null {
  return elementOf(node)?.closest<HTMLDivElement>(".textLayer") ?? null;
}

function resetLayer(registry: SelectionRegistry, textLayer: HTMLDivElement): void {
  const end = registry.layers.get(textLayer);
  registry.dirty.delete(textLayer);
  if (end === undefined) return;
  if (end.parentNode !== textLayer || textLayer.lastChild !== end) {
    textLayer.append(end);
  }
  if (end.style.width !== "") end.style.width = "";
  if (end.style.height !== "") end.style.height = "";
  if (end.style.userSelect !== "") end.style.userSelect = "";
  textLayer.classList.remove("selecting");
}

function resetDirtyLayers(registry: SelectionRegistry): void {
  if (registry.dirty.size === 0) return;
  for (const textLayer of [...registry.dirty]) {
    resetLayer(registry, textLayer);
  }
}

function detectFirefoxOrModernChromium(doc: Document, registry: SelectionRegistry): boolean {
  if (registry.isFirefoxOrModernChromium !== undefined) {
    return registry.isFirefoxOrModernChromium;
  }
  const firstEnd = registry.layers.values().next().value;
  const win = doc.defaultView;
  if (
    firstEnd !== undefined &&
    win !== null &&
    win.getComputedStyle(firstEnd).getPropertyValue("-moz-user-select") === "none"
  ) {
    registry.isFirefoxOrModernChromium = true;
    return true;
  }
  const nav = win?.navigator as
    | (Navigator & {
        readonly userAgentData?: {
          readonly brands?: ReadonlyArray<{ readonly brand: string; readonly version: string }>;
        };
      })
    | undefined;
  const chromiumVersion =
    nav?.userAgentData?.brands?.find(({ brand }) => brand === "Chromium")?.version ??
    /\bChrome\/(\d+)\b/u.exec(nav?.userAgent ?? "")?.[1];
  const modern = chromiumVersion !== undefined && Number.parseInt(chromiumVersion, 10) >= 148;
  registry.isFirefoxOrModernChromium = modern;
  return modern;
}

function rangeMayOverlapRegisteredLayers(
  registry: SelectionRegistry,
  range: Range,
  startLayer: HTMLDivElement | null,
  endLayer: HTMLDivElement | null,
): boolean {
  if (
    (startLayer !== null && registry.layers.has(startLayer)) ||
    (endLayer !== null && registry.layers.has(endLayer))
  ) {
    return true;
  }
  const commonEl = elementOf(range.commonAncestorContainer);
  if (commonEl === null) return false;
  if (registry.unrootedCount === 0 && registry.previewRoots.size > 0) {
    for (const root of registry.previewRoots.keys()) {
      if (commonEl.contains(root) || root.contains(commonEl)) return true;
    }
    return false;
  }
  for (const layer of registry.layers.keys()) {
    if (commonEl.contains(layer)) return true;
  }
  return false;
}

function handleSelectionChange(doc: Document, registry: SelectionRegistry): void {
  const selection = doc.getSelection();
  if (selection === null || selection.rangeCount === 0) {
    resetDirtyLayers(registry);
    registry.prevRange = undefined;
    return;
  }

  // Fast path for collapsed carets (e.g. typing in the chat composer or any input):
  // when the caret is outside all PDF text layers, avoid touching any PDF DOM.
  if (selection.isCollapsed) {
    const anchorLayer = closestTextLayer(selection.anchorNode);
    if (anchorLayer === null || !registry.layers.has(anchorLayer)) {
      resetDirtyLayers(registry);
      registry.prevRange = undefined;
      return;
    }
  }

  const activeTextLayers = new Set<HTMLDivElement>();
  for (let i = 0; i < selection.rangeCount; i += 1) {
    const range = selection.getRangeAt(i);
    const startLayer = closestTextLayer(range.startContainer);
    const endLayer = closestTextLayer(range.endContainer);
    if (startLayer !== null && startLayer === endLayer && registry.layers.has(startLayer)) {
      activeTextLayers.add(startLayer);
      continue;
    }
    if (!rangeMayOverlapRegisteredLayers(registry, range, startLayer, endLayer)) {
      continue;
    }
    for (const textLayerDiv of registry.layers.keys()) {
      if (!activeTextLayers.has(textLayerDiv) && range.intersectsNode(textLayerDiv)) {
        activeTextLayers.add(textLayerDiv);
      }
    }
  }

  if (activeTextLayers.size === 0) {
    resetDirtyLayers(registry);
    registry.prevRange = undefined;
    return;
  }

  for (const textLayerDiv of [...registry.dirty]) {
    if (!activeTextLayers.has(textLayerDiv)) {
      resetLayer(registry, textLayerDiv);
    }
  }
  for (const textLayerDiv of activeTextLayers) {
    if (!textLayerDiv.classList.contains("selecting")) {
      textLayerDiv.classList.add("selecting");
    }
    registry.dirty.add(textLayerDiv);
  }

  if (detectFirefoxOrModernChromium(doc, registry)) {
    return;
  }

  // Legacy Chromium (<148) / WebKit selection-boundary anchor adjustment, scoped strictly
  // to selections inside active PDF text layers.
  const range = selection.getRangeAt(0);
  const prevRange = registry.prevRange;
  let modifyStart = false;
  if (prevRange !== undefined) {
    try {
      modifyStart =
        range.compareBoundaryPoints(range.END_TO_END, prevRange) === 0 ||
        range.compareBoundaryPoints(range.START_TO_END, prevRange) === 0;
    } catch {
      modifyStart = false;
    }
  }
  let anchor: Node | null = modifyStart ? range.startContainer : range.endContainer;
  if (anchor.nodeType === 3) {
    anchor = anchor.parentNode;
  }
  if (
    anchor !== null &&
    anchor.nodeType === 1 &&
    (anchor as Element).classList.contains("highlight")
  ) {
    anchor = anchor.parentNode;
  }
  const parentTextLayer = closestTextLayer(anchor);
  if (parentTextLayer === null) {
    registry.prevRange = range.cloneRange();
    return;
  }
  if (!modifyStart && range.endOffset === 0 && anchor !== null && anchor !== parentTextLayer) {
    let cursor: Node | null = anchor;
    do {
      while (cursor !== null && cursor !== parentTextLayer && cursor.previousSibling === null) {
        cursor = cursor.parentNode;
      }
      if (cursor === null || cursor === parentTextLayer) {
        cursor = null;
        break;
      }
      cursor = cursor.previousSibling;
    } while (cursor !== null && cursor.childNodes.length === 0);
    if (cursor !== null) anchor = cursor;
  }
  const endDiv = registry.layers.get(parentTextLayer);
  if (
    endDiv !== undefined &&
    anchor !== null &&
    anchor !== endDiv &&
    anchor.parentElement !== null &&
    parentTextLayer.contains(anchor.parentElement)
  ) {
    endDiv.style.width = parentTextLayer.style.width;
    endDiv.style.height = parentTextLayer.style.height;
    endDiv.style.userSelect = "text";
    anchor.parentElement.insertBefore(endDiv, modifyStart ? anchor : anchor.nextSibling);
    registry.dirty.add(parentTextLayer);
  }
  registry.prevRange = range.cloneRange();
}

function getOrCreateRegistry(doc: Document): SelectionRegistry {
  let registry = registries.get(doc);
  if (registry !== undefined) return registry;

  const win = doc.defaultView;
  const onPointerDown = (): void => {
    created.isPointerDown = true;
  };
  const onPointerUp = (): void => {
    created.isPointerDown = false;
    resetDirtyLayers(created);
  };
  const onBlur = (): void => {
    created.isPointerDown = false;
    resetDirtyLayers(created);
  };
  const onKeyUp = (): void => {
    if (!created.isPointerDown) {
      resetDirtyLayers(created);
    }
  };
  const onSelectionChange = (): void => {
    handleSelectionChange(doc, created);
  };

  const created: SelectionRegistry = {
    layers: new Map(),
    dirty: new Set(),
    previewRoots: new Map(),
    unrootedCount: 0,
    dispose: () => {
      doc.removeEventListener("pointerdown", onPointerDown);
      doc.removeEventListener("pointerup", onPointerUp);
      win?.removeEventListener("blur", onBlur);
      doc.removeEventListener("keyup", onKeyUp);
      doc.removeEventListener("selectionchange", onSelectionChange);
    },
    isPointerDown: false,
    isFirefoxOrModernChromium: undefined,
    prevRange: undefined,
  };
  registries.set(doc, created);

  doc.addEventListener("pointerdown", onPointerDown);
  doc.addEventListener("pointerup", onPointerUp);
  win?.addEventListener("blur", onBlur);
  doc.addEventListener("keyup", onKeyUp);
  doc.addEventListener("selectionchange", onSelectionChange);
  return created;
}

function registerPdfTextLayerSelection(
  textLayerDiv: HTMLDivElement,
  endOfContent: HTMLDivElement,
): () => void {
  const doc = textLayerDiv.ownerDocument;
  const registry = getOrCreateRegistry(doc);
  const previewRoot = textLayerDiv.closest("[data-pdf-preview]");

  registry.layers.set(textLayerDiv, endOfContent);
  if (previewRoot !== null) {
    registry.previewRoots.set(previewRoot, (registry.previewRoots.get(previewRoot) ?? 0) + 1);
  } else {
    registry.unrootedCount += 1;
  }

  const onMouseDown = (): void => {
    textLayerDiv.classList.add("selecting");
    registry.dirty.add(textLayerDiv);
  };
  const onCopy = (event: ClipboardEvent): void => {
    const selection = doc.getSelection();
    if (selection !== null && event.clipboardData !== null) {
      event.clipboardData.setData(
        "text/plain",
        normalizeUnicode(selection.toString()).replaceAll("\0", ""),
      );
      stopEvent(event);
    }
  };
  textLayerDiv.addEventListener("mousedown", onMouseDown);
  textLayerDiv.addEventListener("copy", onCopy);

  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    textLayerDiv.removeEventListener("mousedown", onMouseDown);
    textLayerDiv.removeEventListener("copy", onCopy);
    registry.dirty.delete(textLayerDiv);
    registry.layers.delete(textLayerDiv);
    registry.prevRange = undefined;
    if (previewRoot !== null) {
      const remaining = (registry.previewRoots.get(previewRoot) ?? 1) - 1;
      if (remaining <= 0) registry.previewRoots.delete(previewRoot);
      else registry.previewRoots.set(previewRoot, remaining);
    } else {
      registry.unrootedCount = Math.max(0, registry.unrootedCount - 1);
    }
    if (registry.layers.size === 0) {
      registry.dispose();
      registries.delete(doc);
    }
  };
}

/**
 * True when a non-collapsed DOM selection currently overlaps the owning PDF preview
 * (`[data-pdf-preview]`, falling back to `host`). Protecting the entire preview while
 * a selection is active prevents intermediate pages from being reclaimed during
 * multi-page Shift/drag selection and silently dropped on copy.
 */
export function hasActiveSelectionInPdfPreview(host: HTMLElement | null): boolean {
  if (host === null) return false;
  const scope = host.closest<HTMLElement>("[data-pdf-preview]") ?? host;
  const selection = scope.ownerDocument.getSelection();
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return false;
  for (let i = 0; i < selection.rangeCount; i += 1) {
    const range = selection.getRangeAt(i);
    if (
      scope.contains(range.startContainer) ||
      scope.contains(range.endContainer) ||
      range.intersectsNode(scope)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Reclaim an offscreen PDF page's text layer immediately when the enclosing PDF preview
 * holds no active selection, or defer reclamation until `selectionchange` clears/leaves
 * the preview. Returns a cleanup that cancels any pending deferred listener.
 */
export function scheduleOffscreenTextReclaim(
  textHost: HTMLElement | null,
  reclaim: () => void,
): () => void {
  if (!hasActiveSelectionInPdfPreview(textHost) || textHost === null) {
    reclaim();
    return () => {};
  }
  const doc = textHost.ownerDocument;
  let active = true;
  const onSelectionChange = (): void => {
    if (!active) return;
    if (!hasActiveSelectionInPdfPreview(textHost)) {
      active = false;
      doc.removeEventListener("selectionchange", onSelectionChange);
      reclaim();
    }
  };
  doc.addEventListener("selectionchange", onSelectionChange);
  return () => {
    if (!active) return;
    active = false;
    doc.removeEventListener("selectionchange", onSelectionChange);
  };
}

/**
 * Create a selectable overlay in a component-owned host.
 * @param host - absolute overlay matching the displayed canvas dimensions.
 * @param onMounted - invoked once the rendered text layer is mounted into `host`, transferring
 *   ownership so a later Canvas abort does not tear down an already-mounted text layer.
 * @returns renderer that attaches the layer to `host` once its text is laid out, before its
 *   promise resolves; a cancelled layer is never attached, and cancellation also releases its
 *   resize observer, listeners, and DOM.
 */
export function pdfTextRenderer(
  host: HTMLDivElement,
  onMounted?: (task: PdfTextTask) => void,
): RenderPdfText {
  return (page, viewport) => {
    let cancelled = false;
    let mounted = false;
    let unregisterSelection: (() => void) | undefined;
    let observer: ResizeObserver | undefined;

    const container = host.ownerDocument.createElement("div");
    container.tabIndex = 0;
    container.className = "textLayer";
    container.style.setProperty("--total-scale-factor", String(viewport.scale * viewport.userUnit));
    container.style.setProperty("--scale-round-x", "1px");
    container.style.setProperty("--scale-round-y", "1px");

    // PDF.js measures each text item against document styles; spans appended to a detached layer do not invalidate them.
    const textLayer = new TextLayer({
      textContentSource: page.streamTextContent({
        includeMarkedContent: true,
        disableNormalization: true,
      }),
      container,
      viewport,
    });

    const applyScale = (width: number): void => {
      if (width > 0) {
        // Width fitting must compose with the viewer's page rotation and translation.
        container.style.scale = String(width / viewport.width);
      }
    };

    const task: PdfTextTask = {
      promise: Promise.resolve(),
      mounted: () => mounted,
      cancel() {
        cancelled = true;
        mounted = false;
        observer?.disconnect();
        observer = undefined;
        unregisterSelection?.();
        unregisterSelection = undefined;
        textLayer.cancel();
        container.replaceChildren();
        container.remove();
      },
    };

    const promise = textLayer.render().then(() => {
      if (cancelled) return;
      // Measure host width before mounting the text spans to avoid forcing synchronous layout
      // across the newly attached text layer.
      applyScale(host.getBoundingClientRect().width);
      const endOfContent = host.ownerDocument.createElement("div");
      endOfContent.className = "endOfContent";
      container.append(endOfContent);
      host.append(container);
      unregisterSelection = registerPdfTextLayerSelection(container, endOfContent);
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver((entries) => {
          const width = entries.at(-1)?.contentRect.width ?? 0;
          applyScale(width);
        });
        observer.observe(host);
      }
      mounted = true;
      onMounted?.(task);
    });

    return {
      promise,
      mounted: task.mounted,
      cancel: task.cancel,
    };
  };
}
