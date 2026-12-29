/**
 * Lazily renders vector SVG snapshots for diagram artifacts (.excalidraw, .mmd / .mermaid)
 * right before publishing or updating a public share. Failures degrade silently so sharing
 * is never blocked.
 */
import {
  ARTIFACT_SHARE_RENDERED_SVG_MAX_CHARS,
  type ArtifactDetail,
  type ArtifactReadFileResult,
  type ArtifactSummary,
} from "@codexhost/shared-contracts/artifacts";
import { renderMermaid, type MermaidImage } from "@deepseek-ai/dsh-client-ui-primitives";
import { getArtifact, readArtifactFile } from "../artifacts-api.ts";
import { artifactsStore } from "../artifacts-store.ts";
import {
  isExcalidrawPath,
  parseExcalidrawScene,
  renderExcalidrawToSvgString,
} from "../viewer/excalidraw-scene.ts";

export type ShareDiagramFormat = "excalidraw" | "mermaid";

export interface ExcalidrawExportModule {
  readonly exportToSvg: (opts: {
    readonly elements: readonly unknown[];
    readonly appState?: Record<string, unknown> | undefined;
    readonly files?: Record<string, unknown> | null | undefined;
  }) => Promise<SVGSVGElement>;
  readonly convertToExcalidrawElements?: (
    elements: readonly unknown[],
    opts?: { readonly regenerateIds?: boolean | undefined },
  ) => readonly unknown[];
}

export interface ShareDiagramRenderDeps {
  readonly renderMermaidFn?: (code: string, dark: boolean) => Promise<MermaidImage>;
  readonly loadExcalidrawFn?: () => Promise<ExcalidrawExportModule>;
  readonly serializeSvgEl?: (el: SVGSVGElement) => string;
  readonly getCachedSummary?: (artifactId: string, hostId?: string) => ArtifactSummary | undefined;
  readonly fetchDetail?: (
    artifactId: string,
    options?: {
      readonly version?: number | undefined;
      readonly hostId?: string | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ) => Promise<ArtifactDetail>;
  readonly fetchFile?: (
    artifactId: string,
    options?: {
      readonly version?: number | undefined;
      readonly path?: string | undefined;
      readonly hostId?: string | undefined;
      readonly signal?: AbortSignal | undefined;
    },
  ) => Promise<ArtifactReadFileResult>;
}

const SVG_DATA_URL_PREFIX = "data:image/svg+xml;charset=utf-8,";

/** Classify whether an entry path requires pre-rendered vector SVG before public share publish. */
export function classifyShareDiagramFormat(
  entryPath: string,
  mediaType?: string,
): ShareDiagramFormat | null {
  const cleanPath = entryPath.trim().split(/[?#]/u, 1)[0]?.toLowerCase() ?? "";
  if (isExcalidrawPath(cleanPath, mediaType)) return "excalidraw";
  if (cleanPath.endsWith(".mmd") || cleanPath.endsWith(".mermaid")) return "mermaid";
  if (mediaType !== undefined && mediaType.toLowerCase().includes("mermaid")) return "mermaid";
  return null;
}

function decodeSvgDataUrl(src: string): string | null {
  if (!src.startsWith(SVG_DATA_URL_PREFIX)) return null;
  try {
    return decodeURIComponent(src.slice(SVG_DATA_URL_PREFIX.length));
  } catch {
    return null;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function needsSkeletonConversion(items: readonly unknown[]): boolean {
  for (const item of items) {
    if (!isPlainRecord(item)) continue;
    if ("label" in item && isPlainRecord(item.label)) return true;
    if ("start" in item && isPlainRecord(item.start)) return true;
    if ("end" in item && isPlainRecord(item.end)) return true;
    if ("children" in item && Array.isArray(item.children)) return true;
    if (typeof item.id !== "string" || item.id.length === 0) return true;
  }
  return false;
}

function sanitizeExcalidrawAppState(raw: unknown): Record<string, unknown> {
  const cleaned: Record<string, unknown> = {
    viewBackgroundColor: "#ffffff",
    currentItemFontFamily: 2,
    currentItemRoughness: 1,
  };
  if (!isPlainRecord(raw)) return cleaned;
  for (const [key, value] of Object.entries(raw)) {
    if (
      key === "collaborators" ||
      key === "theme" ||
      key === "viewModeEnabled" ||
      key === "isLoading" ||
      key === "errorMessage"
    ) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

function sanitizeExcalidrawFiles(raw: unknown): Record<string, unknown> {
  if (!isPlainRecord(raw)) return {};
  const result: Record<string, unknown> = {};
  for (const [id, entry] of Object.entries(raw)) {
    if (isPlainRecord(entry) && typeof entry.dataURL === "string") {
      result[id] = entry;
    }
  }
  return result;
}

function normalizeRenderedSvgOutput(svg: string | null | undefined): string | undefined {
  if (typeof svg !== "string") return undefined;
  const trimmed = svg.trim();
  if (trimmed.length === 0 || trimmed.length > ARTIFACT_SHARE_RENDERED_SVG_MAX_CHARS) {
    return undefined;
  }
  if (!/^<svg(?:\s|>)/iu.test(trimmed) || !/<\/svg\s*>$/iu.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

async function defaultLoadExcalidraw(): Promise<ExcalidrawExportModule> {
  if (typeof window !== "undefined") {
    const win = window as { EXCALIDRAW_ASSET_PATH?: string };
    if (!win.EXCALIDRAW_ASSET_PATH) {
      win.EXCALIDRAW_ASSET_PATH = "/assets/excalidraw/";
    }
  }
  const mod = await import("@excalidraw/excalidraw");
  return {
    exportToSvg: mod.exportToSvg as unknown as ExcalidrawExportModule["exportToSvg"],
    convertToExcalidrawElements:
      mod.convertToExcalidrawElements as unknown as ExcalidrawExportModule["convertToExcalidrawElements"],
  };
}

function defaultSerializeSvgElement(el: SVGSVGElement): string {
  if (typeof XMLSerializer !== "undefined") {
    return new XMLSerializer().serializeToString(el);
  }
  return typeof el.outerHTML === "string" ? el.outerHTML : "";
}

async function renderExcalidrawSourceToSvg(
  source: string,
  deps?: ShareDiagramRenderDeps,
): Promise<string | undefined> {
  const trimmed = source.trim();
  if (trimmed.length === 0) return undefined;

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(trimmed);
  } catch {
    return undefined;
  }

  let rawElements: readonly unknown[] | null = null;
  let appState: Record<string, unknown> = sanitizeExcalidrawAppState(undefined);
  let files: Record<string, unknown> = {};
  let forceSkeleton = false;

  if (Array.isArray(parsedRaw)) {
    rawElements = parsedRaw;
    forceSkeleton = true;
  } else if (isPlainRecord(parsedRaw)) {
    if (parsedRaw.type !== undefined && parsedRaw.type !== "excalidraw") return undefined;
    if (!Array.isArray(parsedRaw.elements)) return undefined;
    rawElements = parsedRaw.elements;
    appState = sanitizeExcalidrawAppState(parsedRaw.appState);
    files = sanitizeExcalidrawFiles(parsedRaw.files);
  } else {
    return undefined;
  }

  // Primary path: lazy-loaded official @excalidraw/excalidraw exportToSvg.
  try {
    const loadExcalidraw = deps?.loadExcalidrawFn ?? defaultLoadExcalidraw;
    const excalidraw = await loadExcalidraw();
    const elements =
      rawElements.length > 0 &&
      (forceSkeleton || needsSkeletonConversion(rawElements)) &&
      typeof excalidraw.convertToExcalidrawElements === "function"
        ? excalidraw.convertToExcalidrawElements(rawElements, { regenerateIds: false })
        : rawElements;

    const svgEl = await excalidraw.exportToSvg({
      elements,
      appState: {
        ...appState,
        exportBackground: true,
        exportWithDarkMode: false,
      },
      files,
    });
    const serialize = deps?.serializeSvgEl ?? defaultSerializeSvgElement;
    const exported = normalizeRenderedSvgOutput(serialize(svgEl));
    if (exported !== undefined) return exported;
  } catch {
    // Fall back to pure-TS Excalidraw SVG renderer below.
  }

  // Secondary fallback: deterministic pure-TS Excalidraw scene SVG renderer.
  try {
    const parsedScene = parseExcalidrawScene(trimmed);
    if (!parsedScene.ok) return undefined;
    const fallbackSvg = renderExcalidrawToSvgString(parsedScene.scene, {
      dark: false,
      padding: 40,
      includeBackground: true,
    });
    return normalizeRenderedSvgOutput(fallbackSvg);
  } catch {
    return undefined;
  }
}

async function renderMermaidSourceToSvg(
  source: string,
  deps?: ShareDiagramRenderDeps,
): Promise<string | undefined> {
  if (source.trim().length === 0) return undefined;
  try {
    const renderFn = deps?.renderMermaidFn ?? renderMermaid;
    const image = await renderFn(source, false);
    const decoded = decodeSvgDataUrl(image.src);
    return normalizeRenderedSvgOutput(decoded);
  } catch {
    return undefined;
  }
}

/** Render a diagram source string (.excalidraw or .mmd/.mermaid) into a clean SVG string. */
export async function renderDiagramSourceToSvg(
  source: string,
  format: ShareDiagramFormat,
  deps?: ShareDiagramRenderDeps,
): Promise<string | undefined> {
  if (format === "excalidraw") {
    return renderExcalidrawSourceToSvg(source, deps);
  }
  return renderMermaidSourceToSvg(source, deps);
}

/**
 * Inspect an artifact prior to public share publish/update and return a pre-rendered vector
 * SVG for `.excalidraw` / `.mmd` / `.mermaid` diagrams. Returns `undefined` for all other
 * artifact formats or whenever rendering fails (never throws).
 */
export async function prepareArtifactShareRenderedSvg(
  params: {
    readonly artifactId: string;
    readonly version: number;
    readonly hostId?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  },
  deps?: ShareDiagramRenderDeps,
): Promise<string | undefined> {
  try {
    const getCached =
      deps?.getCachedSummary ??
      ((id: string, hid?: string) => artifactsStore.getCachedSummary(id, hid)?.summary);
    const cached = getCached(params.artifactId, params.hostId);

    let kind: string;
    let entryPath: string;
    if (cached !== undefined) {
      kind = cached.kind;
      entryPath = cached.entryPath;
    } else {
      const fetchDetail = deps?.fetchDetail ?? getArtifact;
      const detail = await fetchDetail(params.artifactId, {
        version: params.version,
        hostId: params.hostId,
        signal: params.signal,
      });
      kind = detail.artifact.kind;
      entryPath = detail.artifact.entryPath;
    }

    if (kind !== "diagram") return undefined;
    const format = classifyShareDiagramFormat(entryPath);
    if (format === null) return undefined;

    const fetchFile = deps?.fetchFile ?? readArtifactFile;
    const file = await fetchFile(params.artifactId, {
      version: params.version,
      path: entryPath,
      hostId: params.hostId,
      signal: params.signal,
    });
    if (file.truncated || file.encoding !== "utf8") return undefined;

    return await renderDiagramSourceToSvg(file.content, format, deps);
  } catch {
    return undefined;
  }
}
