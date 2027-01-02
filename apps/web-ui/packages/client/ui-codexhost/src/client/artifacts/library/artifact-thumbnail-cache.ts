/** Cached, concurrency-limited real content loader for Artifacts gallery card thumbnails. */
import type { ArtifactKind } from "@codexhost/shared-contracts/artifacts";
import { renderMermaid, type MermaidImage } from "@deepseek-ai/dsh-client-ui-primitives";
import { normalizeHostId, readArtifactFile } from "../artifacts-api.ts";
import { artifactsStore } from "../artifacts-store.ts";
import {
  classifyDocumentEntry,
  readArtifactFileBytes,
  type ArtifactDocumentFormat,
} from "../viewer/artifact-binary-reader.ts";
import { inferImageMediaType } from "../viewer/ArtifactImageView.tsx";
import { buildPassiveSvgImage, isSvgDiagramPath } from "../viewer/diagram-utils.ts";
import {
  isExcalidrawPath,
  parseExcalidrawScene,
  renderExcalidrawToSvgString,
} from "../viewer/excalidraw-scene.ts";
import {
  classifyDataEntry,
  isSpreadsheetFormat,
  parseDelimitedTable,
  parseStructuredTree,
  type HierarchicalDataFormat,
} from "../viewer/structured-data-parser.ts";
import {
  buildArtifactWebSrcDoc,
  decodeArtifactFileBytes,
  readArtifactHostTheme,
} from "../viewer/web-sandbox.ts";

export interface DataTreeThumbnailEntry {
  readonly key: string;
  readonly value: string;
  readonly valueType: "string" | "number" | "boolean" | "null" | "container";
}

export type ArtifactThumbnailPayload =
  | { readonly kind: "document"; readonly markdown: string }
  | {
      readonly kind: "document_binary";
      readonly format: Exclude<ArtifactDocumentFormat, "markdown">;
      readonly fileName: string;
    }
  | { readonly kind: "diagram"; readonly image: MermaidImage }
  | { readonly kind: "web"; readonly srcDoc: string }
  | {
      readonly kind: "image";
      readonly objectUrl: string;
      readonly mediaType: string;
      readonly byteLength: number;
    }
  | {
      readonly kind: "data_table";
      readonly format: "csv" | "tsv";
      readonly headers: readonly string[];
      readonly rows: readonly (readonly string[])[];
      readonly totalRows: number;
      readonly totalCols: number;
    }
  | {
      readonly kind: "data_tree";
      readonly format: HierarchicalDataFormat;
      readonly entries: readonly DataTreeThumbnailEntry[];
      readonly rootSummary: string;
    }
  | {
      readonly kind: "data_spreadsheet";
      readonly format: "xlsx" | "xls";
      readonly fileName: string;
    };

const MAX_CACHE_ENTRIES = 48;
const MAX_CONCURRENT_LOADS = 3;
const DOCUMENT_THUMBNAIL_MAX_CHARS = 2800;
export const DOCUMENT_THUMBNAIL_MAX_BYTES = 16 * 1024;
const IMAGE_THUMBNAIL_MAX_BYTES = 5 * 1024 * 1024;
const IMAGE_THUMBNAIL_MAX_EDGE_PX = 640;
const MAX_IMAGE_BYTES_CACHE_ENTRIES = 8;
const MAX_IMAGE_BYTES_CACHE_TOTAL_BYTES = 12 * 1024 * 1024;
const DATA_TABLE_PREVIEW_COLS = 5;
const DATA_TABLE_PREVIEW_ROWS = 6;
const DATA_TREE_PREVIEW_ENTRIES = 6;

export interface CachedArtifactImageBytes {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly mediaType: string;
  readonly byteLength: number;
}

interface InFlightThumbnailEntry {
  readonly controller: AbortController;
  readonly promise: Promise<ArtifactThumbnailPayload | null>;
  subscribers: number;
}

interface SlotWaiter {
  readonly wake: () => void;
  readonly reject: () => void;
}

const cache = new Map<string, ArtifactThumbnailPayload>();
const inFlight = new Map<string, InFlightThumbnailEntry>();
const imageBytesCache = new Map<string, CachedArtifactImageBytes>();
let imageBytesCacheTotalBytes = 0;

let activeLoads = 0;
const waitQueue: SlotWaiter[] = [];

function createAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function acquireSlot(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(createAbortError());
  if (activeLoads < MAX_CONCURRENT_LOADS) {
    activeLoads += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      const idx = waitQueue.indexOf(waiter);
      if (idx !== -1) waitQueue.splice(idx, 1);
      reject(createAbortError());
    };
    const waiter: SlotWaiter = {
      wake: () => {
        signal.removeEventListener("abort", onAbort);
        activeLoads += 1;
        resolve();
      },
      reject: () => {
        signal.removeEventListener("abort", onAbort);
        reject(createAbortError());
      },
    };
    signal.addEventListener("abort", onAbort, { once: true });
    waitQueue.push(waiter);
  });
}

function releaseSlot(): void {
  activeLoads = Math.max(0, activeLoads - 1);
  const next = waitQueue.shift();
  if (next !== undefined) next.wake();
}

function imageBytesCacheKey(params: {
  readonly artifactId: string;
  readonly version: number;
  readonly path: string;
  readonly hostId?: string | undefined;
}): string {
  const host = normalizeHostId(params.hostId);
  const base = `${params.artifactId}:v${String(params.version)}:${params.path}`;
  return host !== undefined ? `${host}:${base}` : base;
}

export function getCachedArtifactImageBytes(params: {
  readonly artifactId: string;
  readonly version: number;
  readonly path: string;
  readonly hostId?: string | undefined;
}): CachedArtifactImageBytes | null {
  const key = imageBytesCacheKey(params);
  const hit = imageBytesCache.get(key) ?? null;
  if (hit !== null) {
    imageBytesCache.delete(key);
    imageBytesCache.set(key, hit);
  }
  return hit;
}

export function setCachedArtifactImageBytes(params: {
  readonly artifactId: string;
  readonly version: number;
  readonly path: string;
  readonly hostId?: string | undefined;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly mediaType: string;
  readonly truncated?: boolean | undefined;
}): void {
  if (params.truncated === true) return;
  const byteLength = params.bytes.byteLength;
  if (byteLength === 0 || byteLength > MAX_IMAGE_BYTES_CACHE_TOTAL_BYTES) return;

  const key = imageBytesCacheKey(params);
  const prev = imageBytesCache.get(key);
  if (prev !== undefined) {
    imageBytesCacheTotalBytes = Math.max(0, imageBytesCacheTotalBytes - prev.byteLength);
    imageBytesCache.delete(key);
  }

  imageBytesCache.set(key, {
    bytes: params.bytes,
    mediaType: params.mediaType,
    byteLength,
  });
  imageBytesCacheTotalBytes += byteLength;

  while (
    imageBytesCache.size > MAX_IMAGE_BYTES_CACHE_ENTRIES ||
    imageBytesCacheTotalBytes > MAX_IMAGE_BYTES_CACHE_TOTAL_BYTES
  ) {
    const oldestKey = imageBytesCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = imageBytesCache.get(oldestKey);
    imageBytesCache.delete(oldestKey);
    if (oldest !== undefined) {
      imageBytesCacheTotalBytes = Math.max(0, imageBytesCacheTotalBytes - oldest.byteLength);
    }
  }
}

function encodeCanvasToBlob(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality?: number,
): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mimeType, quality);
    } catch {
      resolve(null);
    }
  });
}

function loadHtmlImageFromBlob(blob: Blob, signal: AbortSignal): Promise<HTMLImageElement | null> {
  if (
    typeof Image !== "function" ||
    typeof URL === "undefined" ||
    typeof URL.createObjectURL !== "function"
  ) {
    return Promise.resolve(null);
  }
  const tempUrl = URL.createObjectURL(blob);
  return new Promise<HTMLImageElement | null>((resolve) => {
    const img = new Image();
    let settled = false;
    const finish = (value: HTMLImageElement | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      URL.revokeObjectURL(tempUrl);
      resolve(value);
    };
    const onAbort = () => finish(null);
    if (signal.aborted) {
      finish(null);
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    img.onload = () => finish(img);
    img.onerror = () => finish(null);
    img.src = tempUrl;
  });
}

async function downsampleImageBytesForThumbnail(
  bytes: Uint8Array<ArrayBuffer>,
  mediaType: string,
  signal: AbortSignal,
): Promise<{ readonly blob: Blob; readonly mediaType: string }> {
  const originalBlob = new Blob([bytes], { type: mediaType });
  if (typeof document === "undefined" || mediaType === "image/svg+xml") {
    return { blob: originalBlob, mediaType };
  }

  const canvas = document.createElement("canvas");
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = typeof canvas.getContext === "function" ? canvas.getContext("2d") : null;
  } catch {
    ctx = null;
  }
  if (ctx === null || typeof canvas.toBlob !== "function") {
    return { blob: originalBlob, mediaType };
  }

  const isGif = mediaType === "image/gif";
  let bitmap: ImageBitmap | null = null;
  let source: CanvasImageSource | null = null;
  let srcWidth = 0;
  let srcHeight = 0;

  try {
    if (typeof createImageBitmap === "function") {
      try {
        bitmap = await createImageBitmap(originalBlob);
        source = bitmap;
        srcWidth = bitmap.width;
        srcHeight = bitmap.height;
      } catch {
        bitmap = null;
      }
    }

    if (signal.aborted) return { blob: originalBlob, mediaType };

    if (source === null) {
      const img = await loadHtmlImageFromBlob(originalBlob, signal);
      if (img !== null) {
        source = img;
        srcWidth = img.naturalWidth || img.width;
        srcHeight = img.naturalHeight || img.height;
      }
    }

    if (signal.aborted || source === null || srcWidth <= 0 || srcHeight <= 0) {
      return { blob: originalBlob, mediaType };
    }

    const maxEdge = Math.max(srcWidth, srcHeight);
    if (!isGif && maxEdge <= IMAGE_THUMBNAIL_MAX_EDGE_PX) {
      return { blob: originalBlob, mediaType };
    }

    const scale = Math.min(1, IMAGE_THUMBNAIL_MAX_EDGE_PX / maxEdge);
    const targetWidth = Math.max(1, Math.round(srcWidth * scale));
    const targetHeight = Math.max(1, Math.round(srcHeight * scale));
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    ctx.drawImage(source, 0, 0, targetWidth, targetHeight);

    const candidates: ReadonlyArray<readonly [string, number | undefined]> =
      mediaType === "image/jpeg"
        ? [
            ["image/webp", 0.82],
            ["image/jpeg", 0.82],
          ]
        : [
            ["image/webp", 0.82],
            ["image/png", undefined],
            ["image/jpeg", 0.82],
          ];

    for (const [candidateType, quality] of candidates) {
      if (signal.aborted) return { blob: originalBlob, mediaType };
      const encoded = await encodeCanvasToBlob(canvas, candidateType, quality);
      if (encoded !== null && encoded.size > 0) {
        return {
          blob: encoded,
          mediaType: encoded.type || candidateType,
        };
      }
    }

    return { blob: originalBlob, mediaType };
  } catch {
    return { blob: originalBlob, mediaType };
  } finally {
    bitmap?.close();
    canvas.width = 0;
    canvas.height = 0;
  }
}

function revokePayloadResources(payload: ArtifactThumbnailPayload | undefined): void {
  if (payload?.kind === "image" && typeof URL !== "undefined" && URL.revokeObjectURL) {
    URL.revokeObjectURL(payload.objectUrl);
  }
}

function extractEntryFileName(entryPath: string): string {
  const clean = entryPath.trim().split(/[?#]/u, 1)[0] ?? "";
  const lastSlash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  const base = lastSlash === -1 ? clean : clean.slice(lastSlash + 1);
  return base.length > 0 ? base : entryPath;
}

function cacheKey(options: {
  readonly artifactId: string;
  readonly version: number;
  readonly kind: ArtifactKind;
  readonly entryPath: string;
  readonly dark: boolean;
}): string {
  const themeKey =
    options.kind === "diagram" || options.kind === "web"
      ? options.dark
        ? "dark"
        : "light"
      : "any";
  return `${options.artifactId}:v${String(options.version)}:${options.kind}:${options.entryPath}:${themeKey}`;
}

function setCache(key: string, value: ArtifactThumbnailPayload): void {
  const prev = cache.get(key);
  if (prev !== undefined && prev !== value) {
    revokePayloadResources(prev);
    cache.delete(key);
  }
  cache.set(key, value);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    revokePayloadResources(cache.get(oldestKey));
    cache.delete(oldestKey);
  }
}

function truncateMarkdownForThumbnail(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length <= DOCUMENT_THUMBNAIL_MAX_CHARS) return trimmed;
  const slice = trimmed.slice(0, DOCUMENT_THUMBNAIL_MAX_CHARS);
  const lastBreak = slice.lastIndexOf("\n");
  return lastBreak > DOCUMENT_THUMBNAIL_MAX_CHARS * 0.6 ? slice.slice(0, lastBreak) : slice;
}

function summarizeTreeValue(value: unknown): {
  readonly text: string;
  readonly type: DataTreeThumbnailEntry["valueType"];
} {
  if (value === null || value === undefined) {
    return { text: "null", type: "null" };
  }
  if (typeof value === "boolean") {
    return { text: String(value), type: "boolean" };
  }
  if (typeof value === "number") {
    return { text: String(value), type: "number" };
  }
  if (typeof value === "string") {
    const clean = value.replace(/\s+/gu, " ").trim();
    const clipped = clean.length > 44 ? `${clean.slice(0, 41)}...` : clean;
    return { text: `"${clipped}"`, type: "string" };
  }
  if (Array.isArray(value)) {
    return { text: `[ ${String(value.length)} items ]`, type: "container" };
  }
  if (typeof value === "object") {
    return {
      text: `{ ${String(Object.keys(value as Record<string, unknown>).length)} keys }`,
      type: "container",
    };
  }
  return { text: String(value), type: "string" };
}

function buildDataTreePayload(
  content: string,
  format: HierarchicalDataFormat,
): Extract<ArtifactThumbnailPayload, { readonly kind: "data_tree" }> | null {
  const parsed = parseStructuredTree(content, format);
  if (parsed.ok) {
    const root = parsed.value;
    const entries: DataTreeThumbnailEntry[] = [];
    let rootSummary = format.toUpperCase();
    if (Array.isArray(root)) {
      rootSummary = `[ ${String(root.length)} items ]`;
      for (let i = 0; i < Math.min(root.length, DATA_TREE_PREVIEW_ENTRIES); i += 1) {
        const s = summarizeTreeValue(root[i]);
        entries.push({ key: `[${String(i)}]`, value: s.text, valueType: s.type });
      }
    } else if (typeof root === "object" && root !== null) {
      const pairs = Object.entries(root as Record<string, unknown>);
      rootSummary = `{ ${String(pairs.length)} keys }`;
      for (const [k, v] of pairs.slice(0, DATA_TREE_PREVIEW_ENTRIES)) {
        const s = summarizeTreeValue(v);
        entries.push({ key: k, value: s.text, valueType: s.type });
      }
    } else {
      const s = summarizeTreeValue(root);
      entries.push({ key: "$", value: s.text, valueType: s.type });
    }
    return { kind: "data_tree", format, entries, rootSummary };
  }

  const lines = content
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(0, DATA_TREE_PREVIEW_ENTRIES);
  if (lines.length === 0) return null;
  return {
    kind: "data_tree",
    format,
    entries: lines.map((line, idx) => ({
      key: String(idx + 1),
      value: line.length > 48 ? `${line.slice(0, 45)}...` : line,
      valueType: "string",
    })),
    rootSummary: format.toUpperCase(),
  };
}

export function clearArtifactThumbnailCache(): void {
  for (const payload of cache.values()) {
    revokePayloadResources(payload);
  }
  cache.clear();
  for (const entry of inFlight.values()) {
    entry.controller.abort();
  }
  inFlight.clear();
  imageBytesCache.clear();
  imageBytesCacheTotalBytes = 0;
  while (waitQueue.length > 0) {
    const waiter = waitQueue.shift();
    waiter?.reject();
  }
}

export function getCachedArtifactThumbnail(options: {
  readonly artifactId: string;
  readonly version: number;
  readonly kind: ArtifactKind;
  readonly entryPath: string;
  readonly dark: boolean;
}): ArtifactThumbnailPayload | null {
  const key = cacheKey(options);
  const hit = cache.get(key) ?? null;
  if (hit !== null) {
    // Refresh LRU order.
    cache.delete(key);
    cache.set(key, hit);
  }
  return hit;
}

async function fetchAndRenderThumbnail(
  options: {
    readonly artifactId: string;
    readonly version: number;
    readonly kind: ArtifactKind;
    readonly entryPath: string;
    readonly dark: boolean;
  },
  signal: AbortSignal,
): Promise<ArtifactThumbnailPayload | null> {
  // Binary Office/PDF documents and Excel workbooks render dedicated formatted cards without fetching raw binary blobs.
  if (options.kind === "document") {
    const docFormat = classifyDocumentEntry(options.entryPath);
    if (docFormat !== "markdown") {
      return {
        kind: "document_binary",
        format: docFormat,
        fileName: extractEntryFileName(options.entryPath),
      };
    }
  }

  if (options.kind === "data") {
    const dataFormat = classifyDataEntry(options.entryPath);
    if (isSpreadsheetFormat(dataFormat)) {
      return {
        kind: "data_spreadsheet",
        format: dataFormat,
        fileName: extractEntryFileName(options.entryPath),
      };
    }
  }

  try {
    await acquireSlot(signal);
  } catch {
    return null;
  }

  try {
    if (signal.aborted) return null;

    if (options.kind === "image") {
      if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") {
        return null;
      }
      const res = await readArtifactFileBytes(options.artifactId, {
        version: options.version,
        path: options.entryPath,
        signal,
        maxBytes: IMAGE_THUMBNAIL_MAX_BYTES,
      });
      if (signal.aborted || res.bytes.byteLength === 0) return null;
      const mediaType = inferImageMediaType(options.entryPath, res.mediaType);
      const isComplete = res.bytes.byteLength >= res.byteLength;
      if (isComplete) {
        setCachedArtifactImageBytes({
          artifactId: options.artifactId,
          version: options.version,
          path: options.entryPath,
          bytes: res.bytes,
          mediaType,
        });
      }
      const thumbnail = await downsampleImageBytesForThumbnail(res.bytes, mediaType, signal);
      if (signal.aborted) return null;
      const objectUrl = URL.createObjectURL(thumbnail.blob);
      return {
        kind: "image",
        objectUrl,
        mediaType: thumbnail.mediaType,
        byteLength: res.byteLength,
      };
    }

    const entryFile = await readArtifactFile(options.artifactId, {
      version: options.version,
      path: options.entryPath,
      ...(options.kind === "document" ? { limit: DOCUMENT_THUMBNAIL_MAX_BYTES } : {}),
      signal,
    });
    if (signal.aborted) return null;

    if (options.kind === "document") {
      const markdown = truncateMarkdownForThumbnail(entryFile.content);
      if (markdown.length === 0) return null;
      return { kind: "document", markdown };
    }

    if (options.kind === "diagram") {
      const source = entryFile.content.trim();
      if (source.length === 0) return null;
      if (isExcalidrawPath(options.entryPath, entryFile.mediaType)) {
        const parsed = parseExcalidrawScene(source);
        if (!parsed.ok) return null;
        const svgMarkup = renderExcalidrawToSvgString(parsed.scene, {
          dark: options.dark,
          padding: 24,
          includeBackground: false,
        });
        const image = buildPassiveSvgImage(svgMarkup);
        if (image === null) return null;
        return { kind: "diagram", image };
      }
      const isSvg = isSvgDiagramPath(options.entryPath, entryFile.mediaType);
      const image = isSvg
        ? buildPassiveSvgImage(source)
        : await renderMermaid(source, options.dark);
      if (image === null) return null;
      return { kind: "diagram", image };
    }

    if (options.kind === "data") {
      const dataFormat = classifyDataEntry(options.entryPath, entryFile.mediaType);
      if (isSpreadsheetFormat(dataFormat)) {
        return {
          kind: "data_spreadsheet",
          format: dataFormat,
          fileName: extractEntryFileName(options.entryPath),
        };
      }
      if (dataFormat === "csv" || dataFormat === "tsv") {
        const parsed = parseDelimitedTable(
          entryFile.content,
          dataFormat === "tsv" ? "\t" : ",",
          DATA_TABLE_PREVIEW_ROWS + 2,
        );
        if (parsed.headers.length === 0) return null;
        return {
          kind: "data_table",
          format: dataFormat,
          headers: parsed.headers.slice(0, DATA_TABLE_PREVIEW_COLS),
          rows: parsed.rows
            .slice(0, DATA_TABLE_PREVIEW_ROWS)
            .map((row) => row.slice(0, DATA_TABLE_PREVIEW_COLS)),
          totalRows: parsed.totalRows,
          totalCols: parsed.totalCols,
        };
      }
      return buildDataTreePayload(entryFile.content, dataFormat);
    }

    const entryBytes = decodeArtifactFileBytes(entryFile);
    const hostTheme = readArtifactHostTheme();
    const srcDoc = await buildArtifactWebSrcDoc({
      entryHtmlBytes: entryBytes,
      entryPath: options.entryPath,
      mountGeneration: 0,
      initialTheme: {
        colorScheme: options.dark ? "dark" : "light",
        vars: hostTheme.vars,
      },
      signal,
      readRelativeFile: async (relPath, relSignal) => {
        const res = await readArtifactFile(options.artifactId, {
          version: options.version,
          path: relPath,
          signal: relSignal,
        });
        return decodeArtifactFileBytes(res);
      },
    });
    if (srcDoc.trim().length === 0) return null;
    return { kind: "web", srcDoc };
  } catch {
    return null;
  } finally {
    releaseSlot();
  }
}

export function loadArtifactThumbnail(options: {
  readonly artifactId: string;
  readonly version: number;
  readonly kind: ArtifactKind;
  readonly entryPath: string;
  readonly dark: boolean;
  readonly signal?: AbortSignal | undefined;
}): Promise<ArtifactThumbnailPayload | null> {
  if (options.signal?.aborted) return Promise.resolve(null);

  const key = cacheKey(options);
  const cached = getCachedArtifactThumbnail(options);
  if (cached !== null) return Promise.resolve(cached);

  let entry = inFlight.get(key);
  if (entry === undefined) {
    const controller = new AbortController();
    let nextEntry: InFlightThumbnailEntry;
    const task = fetchAndRenderThumbnail(options, controller.signal)
      .then((payload) => {
        if (payload === null) return null;
        if (controller.signal.aborted) {
          revokePayloadResources(payload);
          return null;
        }
        setCache(key, payload);
        return payload;
      })
      .finally(() => {
        if (inFlight.get(key) === nextEntry) inFlight.delete(key);
      });
    nextEntry = {
      controller,
      promise: task,
      subscribers: 0,
    };
    entry = nextEntry;
    inFlight.set(key, entry);
  }

  const activeEntry = entry;
  activeEntry.subscribers += 1;
  const externalSignal = options.signal;
  if (externalSignal === undefined) {
    return activeEntry.promise;
  }

  return new Promise<ArtifactThumbnailPayload | null>((resolve) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      activeEntry.subscribers = Math.max(0, activeEntry.subscribers - 1);
      if (activeEntry.subscribers === 0) {
        if (inFlight.get(key) === activeEntry) inFlight.delete(key);
        activeEntry.controller.abort();
      }
      resolve(null);
    };
    externalSignal.addEventListener("abort", onAbort, { once: true });
    void activeEntry.promise.then(
      (payload) => {
        if (settled) return;
        settled = true;
        externalSignal.removeEventListener("abort", onAbort);
        resolve(payload);
      },
      () => {
        if (settled) return;
        settled = true;
        externalSignal.removeEventListener("abort", onAbort);
        resolve(null);
      },
    );
  });
}

artifactsStore.onReset(clearArtifactThumbnailCache);
