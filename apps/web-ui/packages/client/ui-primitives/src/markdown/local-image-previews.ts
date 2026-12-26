/**
 * Pure mdast planner for Kettu-style automatic local image link previews.
 * Scans settled Markdown ASTs to attach deduplicated local image links directly
 * beneath the owning paragraph, list item, or table while prioritizing explicit
 * Markdown images (`![alt](...)`) across the entire message.
 */

import type * as Md from "mdast";
import { isLocalFilePath, parseFileLink } from "./file-link.ts";
import { lightboxImageNameOf } from "./extract-images.ts";

/** Safe image extension whitelist aligned with Group Chat inline preview policy. */
const AUTO_PREVIEW_IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

/** One local image link queued for inline preview directly below its owning block. */
export interface LocalImagePreviewItem {
  /** Decoded local file path passed to `MarkdownDelegate.fileImages.resolve`. */
  readonly path: string;
  /** Canonical within-message deduplication key. */
  readonly normalizedPath: string;
  /** Link text from Markdown, falling back to the file basename. */
  readonly alt: string;
  /** File basename for accessible labels and lightbox export names. */
  readonly fileName: string;
}

/**
 * Check whether a decoded local path names an image format eligible for automatic
 * link previews (PNG, JPEG/JPG, WebP, GIF; excludes SVG, remote URLs, and non-images).
 */
export function isAutoPreviewableLocalImagePath(rawPath: string): boolean {
  if (!isLocalFilePath(rawPath)) return false;
  const cleaned = rawPath.replace(/[/\\]+$/u, "");
  const slash = Math.max(cleaned.lastIndexOf("/"), cleaned.lastIndexOf("\\"));
  const base = slash >= 0 ? cleaned.slice(slash + 1) : cleaned;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return false;
  return AUTO_PREVIEW_IMAGE_EXTENSIONS.has(base.slice(dot + 1).toLowerCase());
}

/**
 * Normalize a decoded local file path for within-message deduplication so
 * equivalent spellings (e.g. `./a.png` vs `a.png`, `file:///C:/a.png` vs `C:\a.png`)
 * collapse to one preview entry.
 */
export function normalizeLocalImagePreviewPath(rawPath: string): string {
  let normalized = rawPath.trim().replace(/\\/gu, "/");
  if (/^\/[A-Za-z]:\//u.test(normalized)) {
    normalized = normalized.slice(1);
  }
  normalized = normalized.replace(/\/{2,}/gu, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  normalized = normalized.replace(/\/(?:\.\/)+/gu, "/");
  if (/^[A-Za-z]:\//u.test(normalized)) {
    return normalized.toLowerCase();
  }
  return normalized;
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

function collectExplicitImagePaths(
  nodes: readonly Md.RootContent[],
  definitions: ReadonlyMap<string, Md.Definition>,
  out: Set<string>,
): void {
  for (const node of nodes) {
    switch (node.type) {
      case "code":
      case "inlineCode":
      case "html":
      case "definition":
      case "footnoteDefinition":
        continue;
      case "image": {
        const file = parseFileLink(node.url);
        if (file !== undefined) {
          out.add(normalizeLocalImagePreviewPath(file.path));
        }
        continue;
      }
      case "imageReference": {
        const def = definitions.get(node.identifier.toUpperCase());
        if (def !== undefined) {
          const file = parseFileLink(def.url);
          if (file !== undefined) {
            out.add(normalizeLocalImagePreviewPath(file.path));
          }
        }
        continue;
      }
      default:
        if ("children" in node && Array.isArray(node.children)) {
          collectExplicitImagePaths(node.children as readonly Md.RootContent[], definitions, out);
        }
    }
  }
}

function collectPhrasingLocalImageLinks(
  nodes: readonly Md.PhrasingContent[],
  definitions: ReadonlyMap<string, Md.Definition>,
  claimedPaths: Set<string>,
  out: LocalImagePreviewItem[],
): void {
  const pushCandidate = (url: string, children: readonly Md.PhrasingContent[]): void => {
    if (anchorWrapsOnlyImages(children)) return;
    const file = parseFileLink(url);
    if (file === undefined || !isAutoPreviewableLocalImagePath(file.path)) return;
    const normalizedPath = normalizeLocalImagePreviewPath(file.path);
    if (claimedPaths.has(normalizedPath)) return;
    claimedPaths.add(normalizedPath);
    const fileName = lightboxImageNameOf(file.path);
    const label = textContentOf(children);
    out.push({
      path: file.path,
      normalizedPath,
      alt: label || fileName,
      fileName,
    });
  };

  for (const node of nodes) {
    switch (node.type) {
      case "inlineCode":
      case "html":
      case "image":
      case "imageReference":
      case "text":
      case "break":
      case "footnoteReference":
        continue;
      case "link":
        pushCandidate(node.url, node.children);
        continue;
      case "linkReference": {
        const def = definitions.get(node.identifier.toUpperCase());
        if (def !== undefined) {
          pushCandidate(def.url, node.children);
        }
        continue;
      }
      default:
        if ("children" in node && Array.isArray(node.children)) {
          collectPhrasingLocalImageLinks(
            node.children as readonly Md.PhrasingContent[],
            definitions,
            claimedPaths,
            out,
          );
        }
    }
  }
}

/**
 * Plan per-block local image previews for one settled Markdown document.
 *
 * Ownership rules:
 * - Explicit `![alt](...)` local images anywhere in the document suppress link
 *   previews for the same normalized path (even when the explicit image appears later).
 * - Each normalized path appears at most once per message, attached to its first
 *   owning block (`paragraph` — including direct paragraphs inside `listItem` — or `table`).
 * - Nested lists inside a `listItem` are planned independently by each child `listItem`
 *   so parent and child items never duplicate previews.
 */
export function planLocalImagePreviews(
  root: Md.Root,
  definitions: ReadonlyMap<string, Md.Definition>,
): ReadonlyMap<Md.Nodes, readonly LocalImagePreviewItem[]> {
  const byBlock = new Map<Md.Nodes, readonly LocalImagePreviewItem[]>();
  const claimedPaths = new Set<string>();
  collectExplicitImagePaths(root.children, definitions, claimedPaths);

  const visitBlocks = (nodes: readonly Md.RootContent[]): void => {
    for (const node of nodes) {
      switch (node.type) {
        case "paragraph": {
          const items: LocalImagePreviewItem[] = [];
          collectPhrasingLocalImageLinks(node.children, definitions, claimedPaths, items);
          if (items.length > 0) {
            byBlock.set(node, items);
          }
          break;
        }
        case "table": {
          const items: LocalImagePreviewItem[] = [];
          for (const row of node.children) {
            for (const cell of row.children) {
              collectPhrasingLocalImageLinks(cell.children, definitions, claimedPaths, items);
            }
          }
          if (items.length > 0) {
            byBlock.set(node, items);
          }
          break;
        }
        case "blockquote":
          visitBlocks(node.children);
          break;
        case "list":
          for (const item of node.children) {
            visitBlocks(item.children);
          }
          break;
        case "listItem":
          visitBlocks(node.children);
          break;
        default:
          break;
      }
    }
  };

  visitBlocks(root.children);
  return byBlock;
}
