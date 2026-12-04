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
export function parseGfm(text: string): Root {
  return recoverLocalImages(
    fromMarkdown(text, {
      extensions: [gfm(gfmOptions), cjkFriendlyStrong(), annotationDirectiveSyntax(text)],
      mdastExtensions: [gfmFromMarkdown(), windowsPathDestinations(), annotationDirectiveMdast()],
    }),
    text,
  );
}

/** Bounded LRU cache for settled Markdown ASTs reused across session switches. */
export const SETTLED_MARKDOWN_AST_CACHE_MAX_ENTRIES = 250;
const SETTLED_MARKDOWN_AST_CACHE_MAX_CHARS = 128_000;
const settledAstCache = new Map<string, Root>();

/** Clear the settled Markdown AST LRU cache (intended for tests). */
export function clearSettledMarkdownAstCache(): void {
  settledAstCache.clear();
}

/** Current entry count in the settled Markdown AST cache (intended for tests). */
export function settledMarkdownAstCacheSize(): number {
  return settledAstCache.size;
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
    if (cached !== undefined) {
      settledAstCache.delete(text);
      settledAstCache.set(text, cached);
      return cached;
    }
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
    if (settledAstCache.size > SETTLED_MARKDOWN_AST_CACHE_MAX_ENTRIES) {
      const oldest = settledAstCache.keys().next().value;
      if (oldest !== undefined) settledAstCache.delete(oldest);
    }
  }
  return root;
}
