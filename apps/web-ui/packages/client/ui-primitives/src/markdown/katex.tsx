/**
 * TeX-to-React via KaTeX, replicating the rehype-katex pipeline this renderer
 * replaced: the same three-arm error chain (strict render, `strict: 'ignore'`
 * retry, error span) and a DOM-identical element tree, so settled math keeps
 * its exact markup. KaTeX emits an HTML string; the browser's own HTML parser
 * (`DOMParser`, applying the spec's SVG/MathML foreign-content attribute
 * adjustments KaTeX output relies on) turns it into a tree this module maps
 * onto React elements — KaTeX output is a static span/MathML/SVG vocabulary
 * with no raw user HTML, the same trust shiki's tree gets in CodeBlock.
 *
 * React 18 has no MathML support, so the `.katex-mathml` subtree's elements
 * land in the HTML namespace — exactly as they did under the replaced
 * hast-util-to-jsx-runtime pipeline. The visual arm is the `.katex-html`
 * span tree; the MathML arm serves assistive technology, which reads it by
 * tag name regardless of namespace.
 */

import { createElement } from "react";
import type { CSSProperties, ReactNode } from "react";
import katex from "katex";
import "katex/dist/katex.min.css";

/**
 * Convert one inline `style` attribute string into React's style object.
 * KaTeX emits only plain kebab-case declarations (no custom properties and no
 * nameless declarations), so camel-casing the property is the whole mapping.
 */
function styleObject(css: string): CSSProperties {
  const style: Record<string, string> = {};
  for (const declaration of css.split(";")) {
    const colon = declaration.indexOf(":");
    if (colon === -1) continue;
    const name = declaration.slice(0, colon).trim();
    const key = name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    style[key] = declaration.slice(colon + 1).trim();
  }
  return style;
}

/** Map one parsed DOM node onto a React element (text nodes pass through). */
function domToReact(node: ChildNode, key: number, stats: { nodes: number }): ReactNode {
  stats.nodes += 1;
  if (node.nodeType === Node.TEXT_NODE) return node.textContent;
  /* v8 ignore next 2 -- KaTeX output holds only elements and text; other
     node kinds cannot appear in its serialized vocabulary. */
  if (node.nodeType !== Node.ELEMENT_NODE) return null;
  const element = node as Element;
  const props: Record<string, unknown> = { key };
  for (const attribute of element.attributes) {
    if (attribute.name === "class") props["className"] = attribute.value;
    else if (attribute.name === "style") props["style"] = styleObject(attribute.value);
    else props[attribute.name] = attribute.value;
  }
  const children = [...element.childNodes].map((child, index) => domToReact(child, index, stats));
  return children.length === 0
    ? createElement(element.localName, props)
    : createElement(element.localName, props, ...children);
}

/** Maximum rendered TeX fragments retained across thread switches. */
export const KATEX_CACHE_MAX_ENTRIES = 200;
/** Approximate byte budget for cached rendered KaTeX fragments (2 MiB). */
export const KATEX_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const KATEX_CACHE_MAX_SOURCE_CHARS = 16_384;
const SUSTAINED_WINDOW_HIDDEN_EVENT = "codexhost:window-hidden-sustained";

/** Lightweight byte estimate for a cached KaTeX React tree and its key. */
export function estimateKatexEntryBytes(key: string, html: string, nodeCount: number): number {
  return key.length * 2 + html.length * 2 + nodeCount * 160 + 64;
}

/** Bounded LRU cache for rendered KaTeX trees constrained by entry count and estimated bytes. */
export class KatexCache {
  private readonly entries = new Map<
    string,
    { readonly node: ReactNode; readonly bytes: number }
  >();
  private totalBytes = 0;

  constructor(
    private readonly maxEntries = KATEX_CACHE_MAX_ENTRIES,
    private readonly maxBytes = KATEX_CACHE_MAX_BYTES,
  ) {}

  get size(): number {
    return this.entries.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get(key: string): ReactNode | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.node;
  }

  set(key: string, node: ReactNode, bytes: number): void {
    if (bytes > this.maxBytes || this.maxEntries <= 0) return;
    const existing = this.entries.get(key);
    if (existing !== undefined) {
      this.totalBytes -= existing.bytes;
      this.entries.delete(key);
    }
    this.entries.set(key, { node, bytes });
    this.totalBytes += bytes;
    while (this.entries.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      const oldest = this.entries.entries().next();
      /* v8 ignore next -- loop condition guarantees at least one entry exists. */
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

const katexCache = new KatexCache();

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener(SUSTAINED_WINDOW_HIDDEN_EVENT, () => {
    resetKatexCache();
  });
}

/** Clear the module-wide {@link renderTexToReact} LRU cache and reset its byte counter. */
export function resetKatexCache(): void {
  katexCache.clear();
}

/** Report current entry count of the {@link renderTexToReact} LRU cache. */
export function getKatexCacheSize(): number {
  return katexCache.size;
}

/** Report current estimated byte size of the {@link renderTexToReact} LRU cache. */
export function getKatexCacheBytes(): number {
  return katexCache.bytes;
}

/**
 * Render TeX source to React elements through KaTeX.
 * @param value - The TeX source (math node value; fenced `math` blocks append
 * their trailing newline to match the replaced pipeline's text extraction).
 * @param displayMode - Display (block) versus inline rendering.
 * @returns KaTeX's element tree, or the error span when the source does not
 * parse (colored with KaTeX's stock `errorColor`, matching rehype-katex).
 */
export function renderTexToReact(value: string, displayMode: boolean): ReactNode {
  const cacheable = value.length <= KATEX_CACHE_MAX_SOURCE_CHARS;
  const cacheKey = cacheable ? `${displayMode ? "1" : "0"}\0${value}` : undefined;
  if (cacheKey !== undefined) {
    const cached = katexCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }
  let html: string;
  try {
    html = katex.renderToString(value, { displayMode, throwOnError: true });
  } catch (error) {
    try {
      html = katex.renderToString(value, { displayMode, strict: "ignore", throwOnError: false });
    } catch {
      // KaTeX renders ParseErrors itself under throwOnError: false; only its
      // internal errors reach here, so mirror rehype-katex's manual span.
      /* v8 ignore next 8 */
      return (
        <span className="katex-error" style={{ color: "#cc0000" }} title={String(error)}>
          {value}
        </span>
      );
    }
  }
  const parsed = new DOMParser().parseFromString(html, "text/html");
  const stats = { nodes: 0 };
  const rendered = [...parsed.body.childNodes].map((child, index) =>
    domToReact(child, index, stats),
  );
  if (cacheKey !== undefined) {
    katexCache.set(cacheKey, rendered, estimateKatexEntryBytes(cacheKey, html, stats.nodes));
  }
  return rendered;
}
