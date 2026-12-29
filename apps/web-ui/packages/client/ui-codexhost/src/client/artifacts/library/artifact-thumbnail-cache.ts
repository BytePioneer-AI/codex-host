/** Cached, concurrency-limited real content loader for Artifacts gallery card thumbnails. */
import type { ArtifactKind } from "@codexhost/shared-contracts/artifacts";
import { renderMermaid, type MermaidImage } from "@deepseek-ai/dsh-client-ui-primitives";
import { readArtifactFile } from "../artifacts-api.ts";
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
const IMAGE_THUMBNAIL_MAX_BYTES = 5 * 1024 * 1024;
const DATA_TABLE_PREVIEW_COLS = 5;
const DATA_TABLE_PREVIEW_ROWS = 6;
const DATA_TREE_PREVIEW_ENTRIES = 6;

const cache = new Map<string, ArtifactThumbnailPayload>();
const inFlight = new Map<string, Promise<ArtifactThumbnailPayload | null>>();

let activeLoads = 0;
const waitQueue: Array<() => void> = [];

function acquireSlot(): Promise<void> {
  if (activeLoads < MAX_CONCURRENT_LOADS) {
    activeLoads += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    waitQueue.push(() => {
      activeLoads += 1;
      resolve();
    });
  });
}

function releaseSlot(): void {
  activeLoads = Math.max(0, activeLoads - 1);
  const next = waitQueue.shift();
  if (next !== undefined) next();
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
  inFlight.clear();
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

async function fetchAndRenderThumbnail(options: {
  readonly artifactId: string;
  readonly version: number;
  readonly kind: ArtifactKind;
  readonly entryPath: string;
  readonly dark: boolean;
}): Promise<ArtifactThumbnailPayload | null> {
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

  await acquireSlot();
  const controller = new AbortController();
  const { signal } = controller;
  try {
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
      if (res.bytes.byteLength === 0) return null;
      const mediaType = inferImageMediaType(options.entryPath, res.mediaType);
      const objectUrl = URL.createObjectURL(new Blob([res.bytes], { type: mediaType }));
      return {
        kind: "image",
        objectUrl,
        mediaType,
        byteLength: res.byteLength,
      };
    }

    const entryFile = await readArtifactFile(options.artifactId, {
      version: options.version,
      path: options.entryPath,
      signal,
    });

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
}): Promise<ArtifactThumbnailPayload | null> {
  const key = cacheKey(options);
  const cached = cache.get(key);
  if (cached !== undefined) return Promise.resolve(cached);

  const pending = inFlight.get(key);
  if (pending !== undefined) return pending;

  const task = fetchAndRenderThumbnail(options)
    .then((payload) => {
      if (payload !== null) setCache(key, payload);
      return payload;
    })
    .finally(() => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    });

  inFlight.set(key, task);
  return task;
}
