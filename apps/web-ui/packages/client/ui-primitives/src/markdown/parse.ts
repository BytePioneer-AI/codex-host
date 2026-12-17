/**
 * The markdown renderer's two mdast grammars, one per rendering arm. Each
 * arm is internally consistent — the incremental tail parses, the one-shot
 * parses, and the plain-text projection of a given grammar always agree on
 * where blocks start and end — and the settled grammar is the streaming one
 * plus the math extensions, so the arms differ only where TeX delimiters
 * begin a math construct (a `$$` block is a paragraph while streaming and a
 * math block once settled, by design).
 */

import type { Root } from "mdast";
import { annotationDirectiveMdast, annotationDirectiveSyntax } from "./annotation-directives.ts";
import { recoverLocalImages } from "./local-image-syntax.ts";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { mathFromMarkdown } from "mdast-util-math";
import { gfm } from "micromark-extension-gfm";
import { math } from "micromark-extension-math";
import { cjkFriendlyStrong } from "./cjkFriendlyStrong.ts";
import { mathCompatibility } from "./mathCompatibility.ts";
import { windowsPathDestinations } from "./windows-path-destinations.ts";

/** GFM strikethrough requires `~~`; a single `~` stays literal in ranges such as `10~20`. */
const gfmOptions = { singleTilde: false };

/**
 * Parse GFM markdown (the streaming arm's grammar: no math, so incomplete
 * TeX never flashes KaTeX errors mid-stream).
 * @param text - Markdown source.
 * @returns The mdast root.
 */
export function parseGfm(text: string, streaming = false): Root {
  return recoverLocalImages(
    fromMarkdown(text, {
      extensions: [
        gfm(gfmOptions),
        cjkFriendlyStrong(),
        annotationDirectiveSyntax(text, streaming),
      ],
      mdastExtensions: [gfmFromMarkdown(), windowsPathDestinations(), annotationDirectiveMdast()],
    }),
    text,
  );
}

/** Bounded LRU cache for settled Markdown ASTs reused across session switches. */
export const SETTLED_MARKDOWN_AST_CACHE_MAX_ENTRIES = 250;
/** Approximate byte budget for cached settled Markdown ASTs (16 MiB). */
export const SETTLED_MARKDOWN_AST_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const SETTLED_MARKDOWN_AST_CACHE_MAX_CHARS = 128_000;

interface MdastLikeNode {
  readonly value?: unknown;
  readonly url?: unknown;
  readonly alt?: unknown;
  readonly title?: unknown;
  readonly children?: readonly unknown[];
}

/** Deterministic iterative byte estimate for a cached mdast Root plus its source key. */
export function estimateMarkdownAstBytes(text: string, root: Root): number {
  let bytes = text.length * 2 + 64;
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current !== "object" || current === null) continue;
    const node = current as MdastLikeNode;
    bytes += 160;
    if (typeof node.value === "string") bytes += node.value.length * 2;
    if (typeof node.url === "string") bytes += node.url.length * 2;
    if (typeof node.alt === "string") bytes += node.alt.length * 2;
    if (typeof node.title === "string") bytes += node.title.length * 2;
    if (Array.isArray(node.children)) {
      bytes += node.children.length * 8;
      for (const child of node.children) stack.push(child);
    }
  }
  return bytes;
}

/** Bounded LRU cache for parsed mdast trees, constrained by entry count and estimated bytes. */
export class SettledMarkdownAstCache {
  private readonly entries = new Map<string, { readonly root: Root; readonly bytes: number }>();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = SETTLED_MARKDOWN_AST_CACHE_MAX_ENTRIES,
    private readonly maxBytes = SETTLED_MARKDOWN_AST_CACHE_MAX_BYTES,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get(key: string): Root | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.root;
  }

  set(key: string, root: Root): void {
    const bytes = estimateMarkdownAstBytes(key, root);
    if (bytes > this.maxBytes || this.maxEntries <= 0) return;
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
    this.entries.set(key, { root, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.entries().next();
      if (oldest.done) break;
      const [oldestKey, oldestEntry] = oldest.value;
      this.entries.delete(oldestKey);
      this.totalBytes -= oldestEntry.bytes;
    }
  }

  clear(): void {
    this.entries.clear();
    this.totalBytes = 0;
  }
}

const settledAstCache = new SettledMarkdownAstCache();

/** Clear the settled Markdown AST LRU cache (intended for tests). */
export function clearSettledMarkdownAstCache(): void {
  settledAstCache.clear();
}

/** Current entry count in the settled Markdown AST cache (intended for tests). */
export function settledMarkdownAstCacheSize(): number {
  return settledAstCache.size;
}

/** Current estimated byte size of the settled Markdown AST cache (intended for tests). */
export function settledMarkdownAstCacheBytes(): number {
  return settledAstCache.bytes;
}

/**
 * Parse GFM markdown plus TeX math with the compatibility delimiters
 * (the settled arm's grammar). Reuses a bounded LRU AST cache because the
 * downstream block renderer traverses mdast roots read-only.
 * @param text - Markdown source.
 * @returns The mdast root.
 */
export function parseGfmWithMath(text: string): Root {
  if (text.length <= SETTLED_MARKDOWN_AST_CACHE_MAX_CHARS) {
    const cached = settledAstCache.get(text);
    if (cached !== undefined) return cached;
  }
  const root = recoverLocalImages(
    fromMarkdown(text, {
      // micromark dispatches the last extension first. Compatibility dollar blocks
      // keep opening-line math as content instead of upstream's fence metadata.
      extensions: [
        gfm(gfmOptions),
        cjkFriendlyStrong(),
        math(),
        mathCompatibility(),
        annotationDirectiveSyntax(text),
      ],
      mdastExtensions: [
        gfmFromMarkdown(),
        mathFromMarkdown(),
        windowsPathDestinations(),
        annotationDirectiveMdast(),
      ],
    }),
    text,
  );
  if (text.length <= SETTLED_MARKDOWN_AST_CACHE_MAX_CHARS) {
    settledAstCache.set(text, root);
  }
  return root;
}
