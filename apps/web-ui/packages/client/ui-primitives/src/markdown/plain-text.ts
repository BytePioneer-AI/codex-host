/**
 * Markdown-to-plain-text projection for compact summaries and labels.
 * Parsing shares the renderer's streaming GFM grammar ({@link parseGfm}), so
 * the projection strips exactly the markup the renderer would draw; raw HTML
 * stays literal, links keep their labels, images keep alt text, and code
 * keeps its source text.
 */

import { parseGfm, parseGfmWithMath } from "./parse.ts";
import { renderTexToReact } from "./katex.tsx";
import { fileCitationMarker } from "./annotation-directives.ts";
import { isValidElement, type ReactNode } from "react";

/** Amount of parsed Markdown content returned by the extractor. */
export type MarkdownPlainTextMode = "all" | "first-line" | "first-paragraph";

/** Options for {@link extractMarkdownPlainText}. */
export interface MarkdownPlainTextOptions {
  /** Projection boundary; defaults to the complete document. */
  mode?: MarkdownPlainTextMode;
}

interface MarkdownNode {
  type: string;
  identifier?: string;
  value?: string;
  alt?: string;
  /** Harness file citations carry the path they cite. */
  path?: string;
  purpose?: string;
  lang?: string;
  children?: MarkdownNode[];
}

interface SearchProjection {
  readonly streaming: boolean;
}

function formulaText(value: string, display: boolean): string {
  const text = (node: ReactNode): string => {
    if (typeof node === "string" || typeof node === "number") {
      return String(node);
    }
    if (Array.isArray(node)) {
      return node.map(text).join("");
    }
    if (!isValidElement<{ className?: string; children?: ReactNode }>(node)) {
      return "";
    }
    if (node.props.className === "katex-mathml" || node.type === "svg") {
      return "";
    }
    return text(node.props.children);
  };
  return text(renderTexToReact(value, display));
}

function inlineText(node: MarkdownNode, search?: SearchProjection, inLink = false): string {
  switch (node.type) {
    case "text":
    case "inlineCode":
      return node.value ?? "";
    case "code":
      return search !== undefined &&
        !search.streaming &&
        /^[\w-]+/u.exec(node.lang ?? "")?.[0] === "math"
        ? formulaText(`${node.value ?? ""}\n`, true)
        : (node.value ?? "");
    case "math":
    case "inlineMath":
      return search === undefined ? "" : formulaText(node.value ?? "", node.type === "math");
    case "image":
    case "imageReference":
      return search === undefined ? (node.alt ?? "") : "";
    case "break":
      return "\n";
    case "html":
      return node.value ?? "";
    // An annotation reference is drawn by the renderer that resolves it; the
    // projection has no annotation owner to name, so it contributes nothing.
    case "codexAnnotation":
      return "";
    // A file citation contributes the path it cites: the projection keeps the
    // referenced file name even where no opener exists.
    case "codexFileCitation":
      return search !== undefined && (search.streaming || inLink || !node.path?.trim())
        ? fileCitationMarker({ path: node.path ?? "", purpose: node.purpose })
        : (node.path ?? "");
    default:
      return (
        node.children
          ?.map((child) =>
            inlineText(
              child,
              search,
              inLink || node.type === "link" || node.type === "linkReference",
            ),
          )
          .join("") ?? ""
      );
  }
}

function compactInline(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function blockText(node: MarkdownNode, search?: SearchProjection): string {
  switch (node.type) {
    case "root":
    case "blockquote":
      return (
        node.children
          ?.map((child) => blockText(child, search))
          .filter(Boolean)
          .join("\n\n") ?? ""
      );
    case "paragraph":
    case "heading":
      return compactInline(inlineText(node, search));
    case "code":
      return inlineText(node, search).trim();
    case "list":
      return (
        node.children
          ?.map((child) => blockText(child, search))
          .filter(Boolean)
          .join("\n") ?? ""
      );
    case "listItem":
      return (
        node.children
          ?.map((child) => blockText(child, search))
          .filter(Boolean)
          .join(" ") ?? ""
      );
    case "table":
      return (
        node.children
          ?.map((child) => blockText(child, search))
          .filter(Boolean)
          .join("\n") ?? ""
      );
    case "tableRow":
      return node.children?.map((child) => blockText(child, search)).join("\t") ?? "";
    case "tableCell":
      return compactInline(inlineText(node, search));
    case "html":
      return node.value ?? "";
    case "thematicBreak":
    case "definition":
      return "";
    case "footnoteDefinition":
      return search === undefined ? compactInline(inlineText(node)) : "";
    default:
      return compactInline(inlineText(node, search));
  }
}

function findFirstParagraph(node: MarkdownNode): string | undefined {
  if (node.type === "paragraph") {
    const text = compactInline(inlineText(node));
    if (text !== "") return text;
  }
  for (const child of node.children ?? []) {
    const text = findFirstParagraph(child);
    if (text !== undefined) return text;
  }
  return undefined;
}

function normalizeFullText(text: string): string {
  return text
    .split("\n")
    .map((line) => line.trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function collectFootnoteDefinitions(
  node: MarkdownNode,
  definitions: Map<string, MarkdownNode>,
): void {
  if (node.type === "footnoteDefinition" && node.identifier !== undefined) {
    const identifier = node.identifier.toUpperCase();
    if (!definitions.has(identifier)) {
      definitions.set(identifier, node);
    }
  }
  for (const child of node.children ?? []) {
    collectFootnoteDefinitions(child, definitions);
  }
}

function collectFootnoteReferences(
  node: MarkdownNode,
  references: string[],
  seen: Set<string>,
  includeDefinition = false,
): void {
  if (node.type === "footnoteDefinition" && !includeDefinition) {
    return;
  }
  if (node.type === "footnoteReference" && node.identifier !== undefined) {
    const identifier = node.identifier.toUpperCase();
    if (!seen.has(identifier)) {
      seen.add(identifier);
      references.push(identifier);
    }
  }
  for (const child of node.children ?? []) {
    collectFootnoteReferences(child, references, seen);
  }
}

function fullText(root: MarkdownNode, search?: SearchProjection): string {
  return normalizeFullText(blockText(root, search));
}

function searchText(root: MarkdownNode, search: SearchProjection): string {
  const definitions = new Map<string, MarkdownNode>();
  collectFootnoteDefinitions(root, definitions);

  const references: string[] = [];
  const seen = new Set<string>();
  collectFootnoteReferences(root, references, seen);

  const footnoteTexts: string[] = [];
  for (let index = 0; index < references.length; index += 1) {
    const identifier = references[index];
    if (identifier === undefined) {
      continue;
    }
    const definition = definitions.get(identifier);
    if (definition === undefined) {
      continue;
    }
    const text = (definition.children ?? [])
      .map((child) => blockText(child, search))
      .filter(Boolean)
      .join("\n\n");
    if (text !== "") {
      footnoteTexts.push(text);
    }
    collectFootnoteReferences(definition, references, seen, true);
  }

  return normalizeFullText(
    [blockText(root, search), ...footnoteTexts].filter(Boolean).join("\n\n"),
  );
}

/** Search the same settled or streaming grammar as the visible Markdown, including formula glyphs. */
export function extractMarkdownSearchText(markdown: string, streaming: boolean): string {
  const root = streaming ? parseGfm(markdown) : parseGfmWithMath(markdown);
  return searchText(root as MarkdownNode, { streaming });
}

/**
 * Parse GFM Markdown, remove its presentation markup, and preserve raw HTML literally.
 * @param markdown - Markdown source.
 * @param options - Optional extraction boundary.
 * @returns Plain text for the whole document, first visible line, or first semantic paragraph.
 */
export function extractMarkdownPlainText(
  markdown: string,
  options: MarkdownPlainTextOptions = {},
): string {
  const { mode = "all" } = options;
  const root = parseGfm(markdown) as MarkdownNode;
  const all = fullText(root);
  switch (mode) {
    case "all":
      return all;
    case "first-line":
      return all.split("\n").find((line) => line !== "") ?? "";
    case "first-paragraph":
      return findFirstParagraph(root) ?? all.split("\n").find((line) => line !== "") ?? "";
  }
}
