/**
 * Pure Markdown image extractor for conversation-wide lightbox gallery navigation.
 * Reuses the renderer's cached mdast parser (`parseGfmWithMath`) and `parseFileLink`
 * so extracted image destinations and security filtering stay in lockstep with `render.tsx`.
 */

import type * as Md from "mdast";
import { normalizeUri } from "micromark-util-sanitize-uri";
import type { CodexFileCitationNode } from "./annotation-directives.ts";
import { isLocalFilePath, parseFileLink } from "./file-link.ts";
import { sanitizeMarkdownUrl } from "./MarkdownAnchor.tsx";
import { parseGfmWithMath } from "./parse.ts";

/** Extensions natively decodable by Chromium / WebKit `<img>` elements. */
const LIGHTBOX_RENDERABLE_IMAGE_EXTENSIONS = new Set([
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "bmp",
  "svg",
  "ico",
  "avif",
  "jfif",
]);

/**
 * Check whether a local path or filename has an image extension that browser
 * `<img>` elements can render reliably (excludes `.heic`, `.tiff`, etc.).
 */
export function isLightboxRenderableImagePath(rawPath: string): boolean {
  if (typeof rawPath !== "string" || rawPath.trim() === "") return false;
  const cleaned = rawPath.split(/[?#]/u)[0]?.replace(/[/\\]+$/u, "") ?? "";
  const slash = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const base = slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return false;
  return LIGHTBOX_RENDERABLE_IMAGE_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

/** Extract the final basename segment of a path or URL for display/export labels. */
export function lightboxImageNameOf(rawPath: string): string {
  const cleaned = rawPath.split(/[?#]/u)[0]?.replace(/[/\\]+$/u, "") ?? rawPath;
  const slash = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const base = slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
  return base || rawPath;
}

/** Normalize a local path for case/separator-insensitive gallery matching. */
export function normalizeGalleryFilePath(rawPath: string): string {
  let p = rawPath.trim().replace(/\\/gu, "/");
  if (/^\/[A-Za-z]:\//u.test(p)) p = p.slice(1);
  if (/^[A-Za-z]:\//u.test(p)) return p.toLowerCase();
  return p;
}

/**
 * Strip transient retry `load=<n>` query parameters so gallery lookups match
 * cache-busted retries to the same underlying image URL.
 */
export function normalizeLightboxImageUrl(url: string): string {
  if (!url || url.startsWith("data:") || url.startsWith("blob:")) return url;
  try {
    const parsed = new URL(url);
    if (!parsed.searchParams.has("load")) return url;
    parsed.searchParams.delete("load");
    return parsed.href;
  } catch {
    return url;
  }
}

function remoteImageUrl(url: string): string | undefined {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:" ? url : undefined;
  } catch {
    return undefined;
  }
}

function vocabularyImageUrl(url: string): string | undefined {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" ||
      protocol === "https:" ||
      protocol === "blob:" ||
      protocol === "data:" ||
      url.startsWith("dsh-app://app/api/file?")
      ? url
      : undefined;
  } catch {
    return undefined;
  }
}

export interface ExtractedMarkdownImage {
  readonly kind: "embedded" | "file-link";
  /** Displayable URL, or empty string when a lazy file-path loader must resolve it. */
  readonly src: string;
  readonly alt: string;
  readonly fileName: string;
  readonly filePath?: string | undefined;
}

export interface ExtractMarkdownImagesOptions {
  /** Resolve a decoded local file path to a displayable preview URL. */
  readonly resolveFileImage?: ((path: string) => string | undefined) | undefined;
  /** Standalone fallback resolver for authored Markdown image destinations. */
  readonly resolvePathImage?: ((destination: string) => string | undefined) | undefined;
  /** Include local Markdown file hyperlinks & file citations pointing to renderable images (default `true`). */
  readonly includeFileLinks?: boolean | undefined;
  /**
   * When true, keep local image file references even if `resolveFileImage` currently returns
   * `undefined` (for lazy async loaders such as Desktop Group RPC image caches).
   */
  readonly allowDeferredFilePath?: boolean | undefined;
}

function textContentOf(nodes: readonly Md.PhrasingContent[]): string {
  let out = "";
  for (const node of nodes) {
    if ("value" in node && typeof node.value === "string") {
      out += node.value;
    } else if ("alt" in node && typeof node.alt === "string") {
      out += node.alt;
    } else if ("children" in node && Array.isArray(node.children)) {
      out += textContentOf(node.children as readonly Md.PhrasingContent[]);
    }
  }
  return out.trim();
}

function anchorWrapsOnlyImages(children: readonly Md.PhrasingContent[]): boolean {
  return (
    children.length > 0 &&
    children.every((child) => child.type === "image" || child.type === "imageReference")
  );
}

function collectDefinitions(
  nodes: readonly Md.RootContent[],
  definitions: Map<string, Md.Definition>,
): void {
  for (const node of nodes) {
    if (node.type === "definition") {
      const id = node.identifier.toUpperCase();
      if (!definitions.has(id)) definitions.set(id, node);
    }
    if ("children" in node && Array.isArray(node.children)) {
      collectDefinitions(node.children as readonly Md.RootContent[], definitions);
    }
  }
}

/**
 * Extract all gallery-eligible images referenced in one Markdown message in document order,
 * deduplicating repeated references within the same message.
 */
export function extractMarkdownImages(
  markdown: string,
  options: ExtractMarkdownImagesOptions,
): ExtractedMarkdownImage[] {
  if (
    markdown === "" ||
    (!markdown.includes("](") &&
      !markdown.includes("][") &&
      !markdown.includes("![") &&
      !markdown.includes("]:") &&
      !markdown.includes(":codex-file-citation"))
  ) {
    return [];
  }

  const root = parseGfmWithMath(markdown);
  const definitions = new Map<string, Md.Definition>();
  collectDefinitions(root.children, definitions);

  const includeFileLinks = options.includeFileLinks !== false;
  const allowDeferred = options.allowDeferredFilePath === true;
  const results: ExtractedMarkdownImage[] = [];
  const seen = new Set<string>();

  const pushUnique = (entry: ExtractedMarkdownImage): void => {
    const dedupeKey =
      entry.src !== ""
        ? `url:${normalizeLightboxImageUrl(entry.src)}`
        : entry.filePath !== undefined
          ? `path:${normalizeGalleryFilePath(entry.filePath)}`
          : "";
    if (dedupeKey === "" || seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    results.push(entry);
  };

  const resolveEmbedded = (destination: string, alt: string): void => {
    const file = parseFileLink(destination);
    if (file !== undefined) {
      const resolvedRaw = options.resolveFileImage?.(file.path);
      const resolved = resolvedRaw === undefined ? undefined : vocabularyImageUrl(resolvedRaw);
      if (resolved !== undefined) {
        const name = lightboxImageNameOf(file.path);
        pushUnique({
          kind: "embedded",
          src: resolved,
          alt: alt || name,
          fileName: name,
          filePath: file.path,
        });
        return;
      }
      if (allowDeferred && isLightboxRenderableImagePath(file.path)) {
        const name = lightboxImageNameOf(file.path);
        pushUnique({
          kind: "embedded",
          src: "",
          alt: alt || name,
          fileName: name,
          filePath: file.path,
        });
        return;
      }
    }

    const remote = remoteImageUrl(sanitizeMarkdownUrl(normalizeUri(destination)));
    if (remote !== undefined) {
      const name = alt || lightboxImageNameOf(destination);
      pushUnique({
        kind: "embedded",
        src: remote,
        alt: alt || name,
        fileName: name,
      });
      return;
    }

    const rewritten = options.resolvePathImage?.(destination);
    const allowed = rewritten === undefined ? undefined : vocabularyImageUrl(rewritten);
    if (allowed !== undefined) {
      const name = alt || lightboxImageNameOf(destination);
      pushUnique({
        kind: "embedded",
        src: allowed,
        alt: alt || name,
        fileName: name,
        ...(file !== undefined ? { filePath: file.path } : {}),
      });
    }
  };

  const resolveFileLink = (rawPath: string, label: string): void => {
    if (!includeFileLinks || !isLocalFilePath(rawPath) || !isLightboxRenderableImagePath(rawPath)) {
      return;
    }
    const resolvedRaw = options.resolveFileImage?.(rawPath);
    const resolved = resolvedRaw === undefined ? undefined : vocabularyImageUrl(resolvedRaw);
    if (resolved === undefined && !allowDeferred) return;
    const name = lightboxImageNameOf(rawPath);
    pushUnique({
      kind: "file-link",
      src: resolved ?? "",
      alt: label || name,
      fileName: name,
      filePath: rawPath,
    });
  };

  const visit = (node: Md.RootContent | CodexFileCitationNode, inLink: boolean): void => {
    switch (node.type) {
      case "code":
      case "inlineCode":
      case "html":
      case "definition":
      case "footnoteDefinition":
        return;
      case "image":
        resolveEmbedded(node.url, node.alt ?? "");
        return;
      case "imageReference": {
        const def = definitions.get(node.identifier.toUpperCase());
        if (def !== undefined) resolveEmbedded(def.url, node.alt ?? "");
        return;
      }
      case "link": {
        if (anchorWrapsOnlyImages(node.children)) {
          for (const child of node.children) visit(child, true);
          return;
        }
        const file = parseFileLink(node.url);
        if (file !== undefined) {
          resolveFileLink(file.path, textContentOf(node.children));
        }
        for (const child of node.children) visit(child, true);
        return;
      }
      case "linkReference": {
        const def = definitions.get(node.identifier.toUpperCase());
        if (def !== undefined) {
          if (anchorWrapsOnlyImages(node.children)) {
            for (const child of node.children) visit(child, true);
            return;
          }
          const file = parseFileLink(def.url);
          if (file !== undefined) {
            resolveFileLink(file.path, textContentOf(node.children));
          }
        }
        for (const child of node.children) visit(child, true);
        return;
      }
      case "codexFileCitation": {
        if (!inLink && typeof node.path === "string" && node.path.trim() !== "") {
          resolveFileLink(node.path, lightboxImageNameOf(node.path));
        }
        return;
      }
      default:
        if ("children" in node && Array.isArray(node.children)) {
          for (const child of node.children as readonly Md.RootContent[]) {
            visit(child, inLink);
          }
        }
    }
  };

  for (const child of root.children) {
    visit(child, false);
  }
  return results;
}
