/** Cached, concurrency-limited real content loader for Artifacts gallery card thumbnails. */
import type { ArtifactKind } from "@codexhost/shared-contracts/artifacts";
import { renderMermaid, type MermaidImage } from "@deepseek-ai/dsh-client-ui-primitives";
import { readArtifactFile } from "../artifacts-api.ts";
import { buildPassiveSvgImage, isSvgDiagramPath } from "../viewer/diagram-utils.ts";
import {
  buildArtifactWebSrcDoc,
  decodeArtifactFileBytes,
  readArtifactHostTheme,
} from "../viewer/web-sandbox.ts";

export type ArtifactThumbnailPayload =
  | { readonly kind: "document"; readonly markdown: string }
  | { readonly kind: "diagram"; readonly image: MermaidImage }
  | { readonly kind: "web"; readonly srcDoc: string };

const MAX_CACHE_ENTRIES = 48;
const MAX_CONCURRENT_LOADS = 3;
const DOCUMENT_THUMBNAIL_MAX_CHARS = 2800;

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

function cacheKey(options: {
  readonly artifactId: string;
  readonly version: number;
  readonly kind: ArtifactKind;
  readonly entryPath: string;
  readonly dark: boolean;
}): string {
  const themeKey = options.kind === "document" ? "any" : options.dark ? "dark" : "light";
  return `${options.artifactId}:v${String(options.version)}:${options.kind}:${options.entryPath}:${themeKey}`;
}

function setCache(key: string, value: ArtifactThumbnailPayload): void {
  if (cache.has(key)) cache.delete(key);
  cache.set(key, value);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function truncateMarkdownForThumbnail(content: string): string {
  const trimmed = content.trim();
  if (trimmed.length <= DOCUMENT_THUMBNAIL_MAX_CHARS) return trimmed;
  const slice = trimmed.slice(0, DOCUMENT_THUMBNAIL_MAX_CHARS);
  const lastBreak = slice.lastIndexOf("\n");
  return lastBreak > DOCUMENT_THUMBNAIL_MAX_CHARS * 0.6 ? slice.slice(0, lastBreak) : slice;
}

export function clearArtifactThumbnailCache(): void {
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
  await acquireSlot();
  const controller = new AbortController();
  const { signal } = controller;
  try {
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
      const isSvg = isSvgDiagramPath(options.entryPath, entryFile.mediaType);
      const image = isSvg
        ? buildPassiveSvgImage(source)
        : await renderMermaid(source, options.dark);
      if (image === null) return null;
      return { kind: "diagram", image };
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
