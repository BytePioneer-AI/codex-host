/**
 * Direct mdast→React markdown renderer. Replaces the react-markdown /
 * remark-rehype pipeline with one switch over parsed nodes so streaming can
 * cache frozen blocks as React elements; the rendered DOM is pinned
 * byte-for-byte by `tests/fixtures/markdown-dom` and must not drift.
 *
 * External link and image destinations pass a protocol allowlist; application
 * links resolve through the owner to allowlisted URLs, and settled local file
 * links use an explicit owner callback. Images additionally require
 * absolute HTTP(S), raw HTML renders as literal text (no HTML parser enters
 * the pipeline; only exact `<br>` tags render as `<br />` elements), and
 * KaTeX runs without trusted commands. Fragment-anchor URLs fail
 * the allowlist, so footnote references and back-references render as plain
 * text rather than in-page links.
 *
 * Merge-extensible node unions fall through the documented default (render
 * nothing) rather than ending in assertNever: grammars registered elsewhere
 * may add node types this renderer has no mapping for.
 */

import {
  Fragment,
  createContext,
  createElement,
  useCallback,
  useContext,
  useRef,
  useState,
} from "react";
import type { Key, ReactNode, SyntheticEvent } from "react";
import { createPortal } from "react-dom";
import clsx from "clsx";
import type * as Md from "mdast";
import type {} from "mdast-util-math";
import { normalizeUri } from "micromark-util-sanitize-uri";
import type { CodeToolbarLabels } from "../CodeToolbar.tsx";
import type { CodexFileCitationNode } from "./annotation-directives.ts";
import { CodeBlock } from "./CodeBlock.tsx";
import { LocalImagePreviews } from "./LocalImagePreviews.tsx";
import type { LocalImagePreviewItem } from "./local-image-previews.ts";
import { MarkdownTable } from "./MarkdownTable.tsx";
import { MermaidBlock, type MermaidLabels } from "./MermaidBlock.tsx";
import { isInlineVideoPath, isLocalFilePath, parseFileLink } from "./file-link.ts";
import { linkContextMenuProps } from "./link-context-menu.ts";
import { freshImageUrl, nextImageLoad } from "./image-load.ts";
import { LazyKatexMath } from "./lazy-katex.tsx";
import { LinkIconMedium, classifyLinkPath } from "../LinkIcon.tsx";
import { useMarkdownDelegate } from "./MarkdownDelegate.tsx";
import {
  MarkdownAnchor,
  MarkdownTextLinks,
  sanitizeMarkdownUrl,
  withLeadingGlyph,
} from "./MarkdownAnchor.tsx";
import { HoverCard } from "../HoverCard.tsx";
import { responseAnnotationIndex } from "@codexhost/shared-contracts/annotations";
import { ResponseAnnotationLabel } from "../ResponseAnnotation.tsx";
import type { ResponseAnnotationLabels, ResponseAnnotationView } from "../ResponseAnnotation.tsx";
import { ImageLightbox } from "../ImageLightbox.tsx";
import { useImageLightboxGallery } from "../ImageLightboxGallery.tsx";
import { routeAnnotatedFileToComposer } from "../image-annotator-core.ts";
import { normalizeLightboxImageUrl } from "./extract-images.ts";
import { ImagePreview } from "../ImagePreview.tsx";
import {
  isControlledSameOriginImageUrl,
  useControlledImagePreview,
} from "../image-downsample/index.ts";
import { Button } from "../Button.tsx";
import { InlineImageLoading, useInlineImage } from "../InlineImage.tsx";
import type { PositionedBlock } from "./incremental.ts";
import css from "./MarkdownText.module.css";

/** One annotation a reply may cite, already resolved from the message that carried it. */
export interface MarkdownResponseAnnotations {
  /** Localized card headings. */
  readonly labels: ResponseAnnotationLabels;
  /** @param index - one-based attachment position in the annotating message. */
  readonly resolve: (index: number) => ResponseAnnotationView | undefined;
}

/** Copy-button labels forwarded to fence CodeBlocks (this package is cordis-free, so copy arrives via props). */
export interface MarkdownCodeLabels {
  /** Copy-button idle label. */
  copyLabel: string;
  /** Copy-button label during the post-copy confirmation window. */
  copiedLabel: string;
  /** Shared card controls; omitted for custom toolbar layouts. */
  toolbarLabels?: CodeToolbarLabels | undefined;
}

/** Localized labels for Markdown table controls. */
export interface MarkdownTableLabels {
  /** Label for shrinking a wide/overflowing table into the current reading width. */
  fitWidthLabel: string;
  /** Label for restoring a table back to its natural horizontal-scroll width. */
  restoreWidthLabel: string;
}

/** Localized chrome for a Markdown document. */
export interface MarkdownLabels {
  code: MarkdownCodeLabels;
  footnotes: string;
  /** Localized diagram chrome; older consumers may use the English defaults. */
  mermaid?: MermaidLabels | undefined;
  /** Localized table controls; older consumers may use the English defaults. */
  table?: MarkdownTableLabels | undefined;
}

function remoteImageUrl(url: string): string | undefined {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:" ? url : undefined;
  } catch {
    // Same single failure mode as above: not an absolute URL.
    return undefined;
  }
}

/** Rewritten images may use Web media protocols or the Desktop application's file route. */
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
    // A vocabulary result must be an absolute URL; anything else stays a miss.
    return undefined;
  }
}

/**
 * The displayable source for one image destination: absolute HTTP(S) as
 * authored, otherwise the context's local-path vocabulary when it vouches for
 * the destination. Either miss leaves the authored fallback (alt text) to the
 * caller.
 * @param url - The authored markdown destination.
 * @param pathImages - Rewriting vocabulary, when the render pass has one.
 * @returns The displayable image URL and whether it supports cache-busted error retries, or undefined.
 */
function imageSource(
  url: string,
  pathImages: MarkdownPathImages | undefined,
): { readonly src: string; readonly cacheBustable: boolean } | undefined {
  const remote = remoteImageUrl(sanitizeMarkdownUrl(normalizeUri(url)));
  if (remote !== undefined) return { src: remote, cacheBustable: false };
  const rewritten = pathImages?.resolve(url);
  const allowed = rewritten === undefined ? undefined : vocabularyImageUrl(rewritten);
  return allowed === undefined ? undefined : { src: allowed, cacheBustable: true };
}

/** Link/image reference targets collected from a document (first definition per identifier wins, as in CommonMark). */
export interface ReferenceTargets {
  /** Link/image definitions keyed by upper-cased identifier. */
  definitions: Map<string, Md.Definition>;
  /** Footnote definitions keyed by upper-cased identifier. */
  footnotes: Map<string, Md.FootnoteDefinition>;
}

/**
 * Create an empty {@link ReferenceTargets}.
 * @returns Fresh empty maps.
 */
export function createReferenceTargets(): ReferenceTargets {
  return { definitions: new Map(), footnotes: new Map() };
}

/**
 * Record every definition and footnote definition under `nodes` into
 * `targets`, depth-first, keeping the first definition per identifier.
 * @param nodes - Subtrees to walk (top-level blocks or any nested children).
 * @param targets - Accumulator, typically shared across incremental segments.
 */
export function collectReferenceTargets(
  nodes: readonly Md.RootContent[],
  targets: ReferenceTargets,
): void {
  for (const node of nodes) {
    if (node.type === "definition") {
      const id = node.identifier.toUpperCase();
      if (!targets.definitions.has(id)) targets.definitions.set(id, node);
    } else if (node.type === "footnoteDefinition") {
      const id = node.identifier.toUpperCase();
      if (!targets.footnotes.has(id)) targets.footnotes.set(id, node);
    }
    if ("children" in node) collectReferenceTargets(node.children, targets);
  }
}

/**
 * Local-path image vocabulary for image destinations: the owner maps an
 * authored destination that fails the remote-URL allowlist (an absolute local
 * file path, for example) to a displayable URL it can vouch for. Absent
 * wherever no such vocabulary exists, authored local destinations keep their
 * documented fallback (the image's alt text). Rewritten destinations must be
 * absolute; the renderer re-checks their protocol before emitting them.
 */
export interface MarkdownPathImages {
  /**
   * Resolve one authored image destination.
   * @param value - The destination exactly as the markdown author wrote it.
   * @returns A displayable absolute URL, or undefined when the destination
   * names no displayable image — it then stays inert alt text. Non-data/blob
   * URLs keep their stable URL on mount and append a `load` query parameter
   * only when retrying after a load error.
   */
  resolve(value: string): string | undefined;
}

/**
 * File-mention affordance for inline code: the owner resolves an authored
 * token to the file it names, using its own vocabulary of real files — the
 * renderer never guesses at what looks like a path.
 */
export interface MarkdownFileMentions {
  /**
   * Resolve one inline-code token.
   * @param value - The authored token, exactly as written.
   * @returns The opener with its accessible label, full-path title, and
   * optional resolved path and line for file actions and icon classification,
   * or undefined when the token names no known file — it then stays inert code.
   */
  resolve(value: string):
    | {
        open: () => void;
        label: string;
        title: string;
        path?: string | undefined;
        line?: number | undefined;
      }
    | undefined;
}

/**
 * One render pass's state: immutable options and targets plus the footnote
 * numbering accumulated in document order while references render.
 */
export interface MarkdownRenderContext {
  /** Streaming arm: fences highlight incrementally as they grow; TeX (including ```math fences) stays literal until the settled pass. */
  readonly streaming: boolean;
  /** Localized fence copy-button labels. */
  readonly labels: MarkdownLabels;
  /** Render single newlines inside phrasing text as `<br />` (chat-style soft breaks). */
  readonly breaks?: boolean;
  /** Inside a blockquote's children: tables there always fill the quote's width. */
  readonly inBlockquote?: boolean;
  /** Inline-code file mentions; absent wherever no opener vocabulary exists. */
  readonly fileMentions: MarkdownFileMentions | undefined;
  /**
   * Response-annotation citations: turns `:codex-annotation{index="N"}` inline
   * code into the annotation's inline label; absent leaves the token as code.
   */
  readonly responseAnnotations?: MarkdownResponseAnnotations | undefined;
  /**
   * Harness file citations: turns `:codex-file-citation{path="..."}` into an
   * opener for the cited path; absent leaves the marker as its raw text.
   */
  readonly fileCitations?: MarkdownFileMentions | undefined;
  /** Local-path image vocabulary; absent wherever no rewriting owner exists. */
  readonly pathImages: MarkdownPathImages | undefined;
  /** Inside an anchor's children: interactive mentions must not nest there. */
  readonly inLink?: boolean;
  /** Image sits alone in its paragraph or in an image-only grid (uniform row height). */
  readonly standaloneImage?: boolean;
  /** Reference targets visible to this pass. */
  readonly targets: ReferenceTargets;
  /** Footnote identifiers in first-reference order; a footnote's number is its 1-based index here. */
  readonly footnoteOrder: string[];
  /** References rendered per identifier; drives the section's back-reference count. */
  readonly footnoteCounts: Map<string, number>;
  /** Opt-in per-block local image previews planned for settled chat replies. */
  readonly localImagePreviews?: ReadonlyMap<Md.Nodes, readonly LocalImagePreviewItem[]> | undefined;
}

/**
 * Render top-level blocks. Nodes that render nothing (definitions, unmapped
 * types) are dropped rather than kept as null placeholders, matching the
 * replaced pipeline's child lists so separator newlines land identically.
 * @param blocks - Blocks with their stream-stable render keys.
 * @param context - The pass state; footnote numbering mutates in document order.
 * @returns One React node per rendered block.
 */
export function renderBlocks(
  blocks: readonly PositionedBlock[],
  context: MarkdownRenderContext,
): ReactNode[] {
  return blocks
    .map((block) => renderNode(block.node, block.key, context))
    .filter((element) => element !== null);
}

/**
 * Interleave the newline text nodes the replaced pipeline emitted between
 * block-level children. They are invisible between elements but coalesce
 * into adjacent literal raw-HTML text, where the DOM parity fixtures pin
 * them.
 * @param elements - Rendered block children with empty renders already dropped.
 * @param edges - Also emit the leading and trailing newline (hast's loose wrap).
 * @returns The interleaved children.
 */
export function wrapBlockChildren(elements: readonly ReactNode[], edges: boolean): ReactNode[] {
  const wrapped: ReactNode[] = [];
  for (const element of elements) {
    if (edges || wrapped.length > 0) wrapped.push("\n");
    wrapped.push(element);
  }
  if (edges && elements.length > 0) wrapped.push("\n");
  return wrapped;
}

/**
 * A block child rendered for a parent that must tell paragraphs apart from
 * other blocks (list items unwrap them when tight; footnote bodies receive
 * their back-references inside the trailing paragraph).
 */
type BlockEntry =
  | { paragraph: ReactNode[]; previews?: readonly LocalImagePreviewItem[] | undefined }
  | { element: ReactNode };

/** Render container children into {@link BlockEntry} values, dropping empty renders. */
function renderBlockEntries(
  blocks: readonly Md.RootContent[],
  context: MarkdownRenderContext,
): BlockEntry[] {
  const entries: BlockEntry[] = [];
  for (const [index, block] of blocks.entries()) {
    if (block.type === "paragraph") {
      const images = paragraphImageNodes(block.children, context);
      if (images !== undefined && images.length > 1) {
        entries.push({ element: renderImageGrid(images, index, context) });
      } else if (images !== undefined && images.length === 1) {
        entries.push({
          paragraph: renderChildren(images, { ...context, standaloneImage: true }),
        });
      } else {
        const previews = context.localImagePreviews?.get(block);
        entries.push(
          previews !== undefined && previews.length > 0
            ? { paragraph: renderChildren(block.children, context), previews }
            : { paragraph: renderChildren(block.children, context) },
        );
      }
    } else {
      const element = renderNode(block, index, context);
      if (element !== null) entries.push({ element });
    }
  }
  return entries;
}

function isBlockImageNode(
  node: Md.RootContent | undefined,
  context: MarkdownRenderContext,
): boolean {
  if (node === undefined || context.inLink === true) return false;
  if (node.type === "image") return true;
  return (
    node.type === "imageReference" && context.targets.definitions.has(node.identifier.toUpperCase())
  );
}

function paragraphImageNodes(
  children: readonly Md.RootContent[],
  context: MarkdownRenderContext,
): Md.RootContent[] | undefined {
  const images: Md.RootContent[] = [];
  for (const child of children) {
    if (isBlockImageNode(child, context)) {
      images.push(child);
    } else if (child.type === "break" || (child.type === "text" && /^\s*$/u.test(child.value))) {
      continue;
    } else {
      return undefined;
    }
  }
  return images.length > 0 ? images : undefined;
}

function renderImageGrid(
  images: readonly Md.RootContent[],
  key: Key,
  context: MarkdownRenderContext,
): ReactNode {
  return (
    <p key={key} className={css.imageGrid}>
      {renderChildren(images, { ...context, standaloneImage: true })}
    </p>
  );
}

function renderTextNode(
  value: string,
  key: Key,
  context: MarkdownRenderContext,
  beforeBlockImage: boolean,
  afterBlockImage: boolean,
): ReactNode {
  if (context.breaks !== true) {
    return context.inLink ? value : <MarkdownTextLinks key={key} value={value} />;
  }
  let normalized = value;
  if (afterBlockImage) normalized = normalized.replace(/^[ \t]*(?:\r?\n|\r)[ \t]*/u, "");
  if (beforeBlockImage) normalized = normalized.replace(/[ \t]*(?:\r?\n|\r)[ \t]*$/u, "");
  if (normalized === "") return null;
  if (!/[\r\n]/u.test(normalized)) {
    return context.inLink ? normalized : <MarkdownTextLinks key={key} value={normalized} />;
  }
  const lines = normalized.split(/\r?\n|\r/u);
  return (
    <Fragment key={key}>
      {lines.map((line, lineIndex) => (
        <Fragment key={lineIndex}>
          {lineIndex > 0 && <br />}
          {line === "" ? null : context.inLink ? line : <MarkdownTextLinks value={line} />}
        </Fragment>
      ))}
    </Fragment>
  );
}

function renderChildren(
  nodes: readonly Md.RootContent[],
  context: MarkdownRenderContext,
): ReactNode[] {
  return nodes.map((node, index) => {
    if (node.type === "text") {
      return renderTextNode(
        node.value,
        index,
        context,
        isBlockImageNode(nodes[index + 1], context),
        isBlockImageNode(nodes[index - 1], context),
      );
    }
    if (
      node.type === "break" &&
      context.breaks === true &&
      (isBlockImageNode(nodes[index + 1], context) || isBlockImageNode(nodes[index - 1], context))
    ) {
      return null;
    }
    return renderNode(node, index, context);
  });
}

const HTML_LINE_BREAK_PATTERN = /^<br\s*\/?>$/i;

function renderNode(node: Md.RootContent, key: Key, context: MarkdownRenderContext): ReactNode {
  switch (node.type) {
    case "text":
      return renderTextNode(node.value, key, context, false, false);
    case "paragraph": {
      const images = paragraphImageNodes(node.children, context);
      if (images !== undefined && images.length > 1) return renderImageGrid(images, key, context);
      if (images !== undefined && images.length === 1) {
        return <p key={key}>{renderChildren(images, { ...context, standaloneImage: true })}</p>;
      }
      const paragraph = <p key={key}>{renderChildren(node.children, context)}</p>;
      const previews = context.localImagePreviews?.get(node);
      if (previews === undefined || previews.length === 0) return paragraph;
      return (
        <Fragment key={key}>
          {paragraph}
          <LocalImagePreviews items={previews} />
        </Fragment>
      );
    }
    case "heading":
      return createElement(`h${node.depth}`, { key }, ...renderChildren(node.children, context));
    case "blockquote":
      return (
        <blockquote key={key}>
          {wrapBlockChildren(
            renderChildren(node.children, { ...context, inBlockquote: true }).filter(
              (child) => child !== null,
            ),
            true,
          )}
        </blockquote>
      );
    case "thematicBreak":
      return <hr key={key} />;
    case "break":
      // The replaced pipeline emitted a newline text node after each <br>.
      return (
        <Fragment key={key}>
          <br />
          {"\n"}
        </Fragment>
      );
    case "strong":
      return <strong key={key}>{renderChildren(node.children, context)}</strong>;
    case "emphasis":
      return <em key={key}>{renderChildren(node.children, context)}</em>;
    case "delete":
      return <del key={key}>{renderChildren(node.children, context)}</del>;
    case "inlineCode": {
      // Parity with mdast-util-to-hast: inline code renders line endings as spaces.
      const value = node.value.replace(/\r?\n|\r/g, " ");
      // An inline-code token that is entirely an absolute HTTP(S) URL keeps
      // its code chrome and gains the same safe external anchor as a link;
      // commands, partial URLs, and other schemes stay inert. The value is
      // authored text, not a parsed destination, so no normalizeUri: port,
      // path, and query render unchanged.
      const href = inlineCodeHttpUrl(value);
      if (href !== undefined) return <code key={key}>{renderSafeLink(href, [value], "link")}</code>;
      // A token the owner's file-mention vocabulary recognizes opens that
      // file; the resolver, not this renderer, decides what names a file.
      // Inside an anchor the token stays inert — a button cannot nest there.
      const mention = context.inLink === true ? undefined : context.fileMentions?.resolve(value);
      if (mention !== undefined)
        return <MarkdownFileCitation key={key} path={value} citation={mention} inline />;
      return <code key={key}>{value}</code>;
    }
    case "codexAnnotation": {
      const citations = context.responseAnnotations;
      const index = responseAnnotationIndex(node.index);
      const annotation = index === undefined ? undefined : citations?.resolve(index);
      // Desktop draws a label only for a canonical index whose annotation this
      // Turn still resolves; inside an anchor the reference keeps only its text.
      if (citations === undefined || index === undefined || annotation === undefined) return null;
      if (context.inLink === true) return citations.labels.label(index);
      return (
        <span key={key} className={css.annotationCitation}>
          <ResponseAnnotationLabel
            index={index}
            annotation={annotation}
            labels={citations.labels}
          />
        </span>
      );
    }
    case "codexFileCitation": {
      // Desktop opens a cited file through the owner's vocabulary, exactly like
      // an inline-code file mention; inside an anchor the marker stays text.
      const citation =
        context.inLink === true || node.path.trim() === ""
          ? undefined
          : context.fileCitations?.resolve(node.path);
      if (citation !== undefined)
        return <MarkdownFileCitation key={key} path={node.path} citation={citation} />;
      // Without an opener vocabulary the marker keeps its raw spelling, so no
      // citation information is lost (matching the file-mention fallback).
      return <Fragment key={key}>{fileCitationMarker(node)}</Fragment>;
    }
    case "html":
      if (HTML_LINE_BREAK_PATTERN.test(node.value)) return <br key={key} />;
      // No HTML parser enters the pipeline: all other raw HTML stays literal text.
      return node.value;
    case "code":
      return renderCode(node, key, context);
    case "math":
      return <LazyKatexMath key={key} value={node.value} displayMode={true} />;
    case "inlineMath":
      return <LazyKatexMath key={key} value={node.value} displayMode={false} />;
    case "list":
      return renderList(node, key, context);
    case "listItem":
      // Reachable only in hand-built trees: the grammar emits items inside lists.
      return renderListItem(node, listItemLoose(node), key, context);
    case "table":
      return renderTable(node, key, context);
    case "link":
      return renderLinkNode(node.url, node.children, key, context);
    case "linkReference":
      return renderLinkReference(node, key, context);
    case "image":
      return renderImage(node.url, node.alt ?? "", key, context);
    case "imageReference":
      return renderImageReference(node, key, context);
    case "footnoteReference":
      return renderFootnoteReference(node, key, context);
    case "definition":
    case "footnoteDefinition":
      // Targets render elsewhere: definitions resolve references in place;
      // footnote bodies render in the trailing section.
      return null;
    default:
      // Documented default for the merge-extensible union: node types without
      // a mapping (tableRow/tableCell outside a table, frontmatter, future
      // grammar contributions) render nothing.
      return null;
  }
}

function MarkdownCodeBlock({
  code,
  lang,
  streaming,
  labels,
}: {
  readonly code: string;
  readonly lang: string | undefined;
  readonly streaming: boolean;
  readonly labels: MarkdownCodeLabels;
}): ReactNode {
  const { collapsibleCodeBlocks, expandCodeLabel, collapseCodeLabel } = useMarkdownDelegate();
  return (
    <CodeBlock
      code={code}
      lang={lang}
      streaming={streaming}
      collapsible={collapsibleCodeBlocks}
      expandCodeLabel={expandCodeLabel}
      collapseCodeLabel={collapseCodeLabel}
      copyLabel={labels.copyLabel}
      copiedLabel={labels.copiedLabel}
      toolbarLabels={labels.toolbarLabels}
    />
  );
}

function renderCode(node: Md.Code, key: Key, context: MarkdownRenderContext): ReactNode {
  const language = node.lang ?? undefined;
  if (node.value === "") {
    // Parity: the replaced pipeline kept the stock <pre> for an empty fence.
    return (
      <pre key={key}>
        <code className={language === undefined ? undefined : `language-${language}`} />
      </pre>
    );
  }
  // The replaced pipeline recovered the grammar id from the hast class with
  // /language-([\w-]+)/, which truncates at the first non-word character.
  const lang = language === undefined ? undefined : /^[\w-]+/.exec(language)?.[0];
  if (!context.streaming && lang === "math") {
    // ```math fences render as display TeX once settled (rehype-katex parity);
    // its text extraction saw the code block's trailing newline.
    return <LazyKatexMath key={key} value={`${node.value}\n`} displayMode={true} />;
  }
  const source = (
    <MarkdownCodeBlock
      key={key}
      // The replaced hast pipeline appended one synthetic newline that
      // CodeBlock's display trim removes; feeding the bare value would make
      // that trim eat a REAL trailing blank line inside the fence instead.
      code={`${node.value}\n`}
      lang={lang}
      // Streaming keys are source offsets, stable while the fence grows, so
      // the CodeBlock instance (and its incremental highlight session)
      // survives every chunk. A fence whose info string is still mid-chunk
      // has no content yet and took the empty-fence arm above, so `lang`
      // here is final: it can never re-resolve to a different grammar.
      streaming={context.streaming}
      labels={context.labels.code}
    />
  );
  return !context.streaming && lang?.toLowerCase() === "mermaid" ? (
    <MermaidBlock key={key} code={node.value} labels={context.labels.mermaid}>
      {source}
    </MermaidBlock>
  ) : (
    source
  );
}

/** A list is loose when it or any of its items is spread; every item then keeps its paragraphs. */
function listLoose(list: Md.List): boolean {
  return (list.spread ?? false) || list.children.some(listItemLoose);
}

function listItemLoose(item: Md.ListItem): boolean {
  return item.spread ?? item.children.length > 1;
}

function renderList(node: Md.List, key: Key, context: MarkdownRenderContext): ReactNode {
  const loose = listLoose(node);
  const properties: { start?: number; className?: string } = {};
  if (typeof node.start === "number" && node.start !== 1) properties.start = node.start;
  if (node.children.some((item) => typeof item.checked === "boolean")) {
    properties.className = "contains-task-list";
  }
  return createElement(
    node.ordered === true ? "ol" : "ul",
    { key, ...properties },
    ...node.children.map((item, index) => renderListItem(item, loose, index, context)),
  );
}

function renderListItem(
  item: Md.ListItem,
  loose: boolean,
  key: Key,
  context: MarkdownRenderContext,
): ReactNode {
  const entries = renderBlockEntries(item.children, context);
  const task = typeof item.checked === "boolean";
  if (task) {
    const checkbox = (
      <input key="task-checkbox" type="checkbox" checked={item.checked === true} disabled />
    );
    const head = entries[0];
    if (head !== undefined && "paragraph" in head) {
      head.paragraph = head.paragraph.length > 0 ? [checkbox, " ", ...head.paragraph] : [checkbox];
    } else {
      entries.unshift({ paragraph: [checkbox] });
    }
  }
  // Newline placement and tight-paragraph unwrapping mirror
  // mdast-util-to-hast's list-item handler: a newline before every child
  // except a tight leading paragraph, and after a trailing non-paragraph
  // (or any trailing child when loose).
  const parts: ReactNode[] = [];
  for (const [index, entry] of entries.entries()) {
    const isParagraph = "paragraph" in entry;
    if (loose || index !== 0 || !isParagraph) parts.push("\n");
    if (!isParagraph) {
      parts.push(entry.element);
    } else {
      if (loose) parts.push(<p key={`p-${index}`}>{entry.paragraph}</p>);
      else parts.push(<Fragment key={`p-${index}`}>{entry.paragraph}</Fragment>);
      if (entry.previews !== undefined && entry.previews.length > 0) {
        parts.push(<LocalImagePreviews key={`p-${index}-previews`} items={entry.previews} />);
      }
    }
  }
  const tail = entries[entries.length - 1];
  if (tail !== undefined && (loose || !("paragraph" in tail))) parts.push("\n");
  return (
    <li key={key} className={task ? "task-list-item" : undefined}>
      {parts}
    </li>
  );
}

function renderTable(node: Md.Table, key: Key, context: MarkdownRenderContext): ReactNode {
  const align = node.align ?? null;
  const [headRow, ...bodyRows] = node.children;
  const columns = align === null ? (headRow?.children.length ?? 0) : align.length;
  // Four or more columns read as a comparison matrix: the block keeps the
  // table at natural width and exposes the stable `md-table-wide` hook so a
  // hosting layout (the chat transcript) can widen it past the message
  // column. Narrower tables — and any table inside a blockquote — fill the
  // column and wrap instead (deepsuite chat TableWrapper parity).
  const wide = columns >= 4 && context.inBlockquote !== true;
  const table = (
    <table>
      {headRow !== undefined && <thead>{renderTableRow(headRow, "th", align, 0, context)}</thead>}
      {bodyRows.length > 0 && (
        <tbody>
          {bodyRows.map((row, index) => renderTableRow(row, "td", align, index + 1, context))}
        </tbody>
      )}
    </table>
  );
  const markdownTable = (
    <MarkdownTable
      key={key}
      wide={wide}
      copyLabel={context.labels?.code.copyLabel ?? "Copy"}
      copiedLabel={context.labels?.code.copiedLabel ?? "Copied"}
      fitWidthLabel={context.labels?.table?.fitWidthLabel}
      restoreWidthLabel={context.labels?.table?.restoreWidthLabel}
    >
      {table}
    </MarkdownTable>
  );
  const previews = context.localImagePreviews?.get(node);
  if (previews === undefined || previews.length === 0) return markdownTable;
  return (
    <Fragment key={key}>
      {markdownTable}
      <LocalImagePreviews items={previews} />
    </Fragment>
  );
}

function renderTableRow(
  row: Md.TableRow,
  cellTag: "th" | "td",
  align: readonly Md.AlignType[] | null,
  key: Key,
  context: MarkdownRenderContext,
): ReactNode {
  // With column alignment present, every row renders exactly one cell per
  // column, padding or truncating the row (mdast-util-to-hast parity).
  const length = align === null ? row.children.length : align.length;
  const cells: ReactNode[] = [];
  for (let index = 0; index < length; index++) {
    const cell = row.children[index];
    const alignValue = align?.[index];
    cells.push(
      createElement(
        cellTag,
        // hast-util-to-jsx-runtime's default tableCellAlignToStyle turned the
        // deprecated align attribute into an inline style; keep that DOM.
        { key: index, style: alignValue == null ? undefined : { textAlign: alignValue } },
        ...(cell === undefined ? [] : renderChildren(cell.children, context)),
      ),
    );
  }
  return <tr key={key}>{cells}</tr>;
}

/**
 * True when an anchor's markdown children are all images, so the anchor is a
 * clickable picture (badge, thumbnail): the leading URL glyph would dangle
 * beside the image instead of leading link text, so those anchors skip it.
 */
function anchorWrapsOnlyImages(children: Md.PhrasingContent[]): boolean {
  return (
    children.length > 0 &&
    children.every((child) => child.type === "image" || child.type === "imageReference")
  );
}

/**
 * Return the normalized inline-code text when a link's sole child is an
 * inline-code token, so the link and its leading glyph render inside the code
 * pill (matching URL-promoted inline code and file mentions).
 */
function singleInlineCodeValue(children: Md.PhrasingContent[]): string | undefined {
  if (children.length !== 1) return undefined;
  const only = children[0];
  if (only?.type !== "inlineCode") return undefined;
  return only.value.replace(/\r?\n|\r/g, " ");
}

function containsImage(node: Md.RootContent): boolean {
  return (
    node.type === "image" ||
    node.type === "imageReference" ||
    ("children" in node && node.children.some(containsImage))
  );
}

// Keep retries outside the navigation target, including for mixed text/image links.
const ImageRetryTarget = createContext<HTMLSpanElement | null>(null);

function ImageLink({ children }: { children: ReactNode }): ReactNode {
  const [target, setTarget] = useState<HTMLSpanElement | null>(null);
  return (
    <ImageRetryTarget.Provider value={target}>
      {children}
      <span ref={setTarget} />
    </ImageRetryTarget.Provider>
  );
}

function renderLinkNode(
  url: string,
  children: Md.PhrasingContent[],
  key: Key,
  context: MarkdownRenderContext,
): ReactNode {
  if (!url.startsWith("group-member://")) {
    const codeValue = singleInlineCodeValue(children);
    if (codeValue !== undefined) {
      return (
        <code key={key}>{renderAnchor(url, [codeValue], "link", true, context.streaming)}</code>
      );
    }
  }
  const anchor = renderAnchor(
    url,
    renderChildren(children, { ...context, inLink: true }),
    key,
    !anchorWrapsOnlyImages(children),
    context.streaming,
  );
  return children.some(containsImage) ? <ImageLink key={key}>{anchor}</ImageLink> : anchor;
}

/** Owner-resolved or allowlisted anchor; unsupported destinations retain only their label. */
function renderSafeLink(href: string, children: ReactNode[], key: Key, glyph = true): ReactNode {
  return (
    <MarkdownAnchor key={key} href={href} glyph={glyph}>
      {children}
    </MarkdownAnchor>
  );
}

/** Local destinations use the scoped file delegate after settlement. */
function renderAnchor(
  url: string,
  children: ReactNode[],
  key: Key,
  glyph = true,
  streaming = false,
): ReactNode {
  if (url.startsWith("group-member://")) {
    return (
      <span
        key={key}
        className={css.groupMentionChip}
        data-group-mention={url.slice("group-member://".length)}
      >
        {children}
      </span>
    );
  }
  const file = streaming ? undefined : parseFileLink(url);
  if (file !== undefined) {
    return (
      <MarkdownFileLink key={key} href={url} file={file} glyph={glyph}>
        {children}
      </MarkdownFileLink>
    );
  }
  return renderSafeLink(normalizeUri(url), children, key, glyph);
}

function MarkdownFileLink({
  href,
  file,
  glyph,
  children,
}: {
  readonly href: string;
  readonly file: { path: string; line?: number; endLine?: number };
  readonly glyph: boolean;
  readonly children: ReactNode[];
}): ReactNode {
  const { openFile, onLinkContextMenu, fileImages } = useMarkdownDelegate();
  if (openFile === undefined) return <>{children}</>;
  // Pure-image anchors already contain their preview and keep one navigation target.
  const preview = glyph && classifyLinkPath(file.path) === "image" ? fileImages : undefined;
  const src = preview?.resolve(file.path);
  const open = (external: boolean) => {
    openFile(file.path, {
      ...(file.line === undefined ? {} : { line: file.line }),
      ...(external ? { external: true } : {}),
    });
  };
  const anchor = (
    <span
      role="button"
      tabIndex={0}
      className={clsx(css.fileMention, css.fileLink)}
      title={src === undefined ? file.path : undefined}
      data-file-path={src === undefined ? file.path : undefined}
      data-file-line={src === undefined && file.line !== undefined ? String(file.line) : undefined}
      data-file-end-line={
        src === undefined && file.endLine !== undefined ? String(file.endLine) : undefined
      }
      {...linkContextMenuProps(onLinkContextMenu, { kind: "file", href, ...file })}
      onClick={(event) => {
        if (event.currentTarget.ownerDocument.getSelection()?.isCollapsed === false) return;
        open(event.ctrlKey || event.metaKey);
      }}
      onKeyDown={(event) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        open(event.ctrlKey || event.metaKey);
      }}
    >
      {glyph
        ? withLeadingGlyph(
            <LinkIconMedium kind={classifyLinkPath(file.path)} className={css.linkIcon} />,
            children,
          )
        : children}
    </span>
  );
  if (src === undefined || preview === undefined) return anchor;
  return (
    <HoverCard
      inline
      anchor={anchor}
      content={
        <>
          <ImagePreview
            src={src}
            alt={file.path}
            loadingLabel={preview.labels.loading}
            failedLabel={preview.labels.failed}
          />
          <span className={css.previewName}>{file.path.split(/[\\/]/u).pop()}</span>
        </>
      }
    />
  );
}

function MarkdownFileCitation({
  path,
  citation,
  inline = false,
}: {
  readonly inline?: boolean;
  readonly path: string;
  readonly citation: NonNullable<ReturnType<MarkdownFileMentions["resolve"]>>;
}): ReactNode {
  const { openFile, onLinkContextMenu } = useMarkdownDelegate();
  // Keep literal # and % characters in filenames. The owner decides which actions are available.
  const target = inline ? citation.path : path;
  const menu = openFile && target && isLocalFilePath(target) ? onLinkContextMenu : undefined;
  return (
    <code>
      <button
        type="button"
        className={css.fileMention}
        title={citation.title}
        aria-label={citation.label}
        aria-description={inline ? citation.title : undefined}
        onClick={(event) => {
          if (inline && event.currentTarget.ownerDocument.getSelection()?.isCollapsed === false)
            return;
          citation.open();
        }}
        {...linkContextMenuProps(menu, {
          kind: "file",
          href: path,
          path: target ?? path,
          ...(inline && citation.line !== undefined ? { line: citation.line } : {}),
        })}
      >
        {withLeadingGlyph(
          <LinkIconMedium kind={classifyLinkPath(target ?? path)} className={css.linkIcon} />,
          [path],
        )}
      </button>
    </code>
  );
}

/** Rebuild the raw marker of an unresolvable file citation, preserving the data. */
function fileCitationMarker(node: CodexFileCitationNode): string {
  const path = node.path.replaceAll('"', '\\"');
  const attributes =
    node.purpose === undefined
      ? `path="${path}"`
      : `path="${path}" purpose="${node.purpose.replaceAll('"', '\\"')}"`;
  return `:codex-file-citation{${attributes}}`;
}

/**
 * The complete inline-code value when it is exactly an absolute HTTP(S) URL
 * (no surrounding whitespace); anything else stays inert code.
 */
function inlineCodeHttpUrl(value: string): string | undefined {
  if (value.trim() !== value) return undefined;
  try {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:" ? value : undefined;
  } catch {
    // Not an absolute URL at all — the only way new URL() rejects a string.
    return undefined;
  }
}

function renderImage(
  url: string,
  alt: string,
  key: Key,
  context: MarkdownRenderContext,
): ReactNode {
  return (
    <MarkdownImage
      key={`${key}:${url}`}
      destination={url}
      alt={alt}
      pathImages={context.pathImages}
      streaming={context.streaming}
      inLink={context.inLink === true}
      standalone={context.standaloneImage === true}
    />
  );
}

function MarkdownImage({
  destination,
  alt,
  pathImages,
  streaming,
  inLink,
  standalone,
}: {
  destination: string;
  alt: string;
  pathImages: MarkdownPathImages | undefined;
  streaming: boolean;
  inLink: boolean;
  standalone: boolean;
}): ReactNode {
  const { fileImages, fileVideos } = useMarkdownDelegate();
  const file = streaming ? undefined : parseFileLink(destination);
  if (file !== undefined && !inLink && isInlineVideoPath(file.path) && fileVideos !== undefined) {
    const videoSrc = fileVideos.resolve(file.path);
    const label = alt || destination;
    const fallback = (
      <MarkdownFileLink href={destination} file={file} glyph>
        {[label]}
      </MarkdownFileLink>
    );
    if (videoSrc === undefined) return fallback;
    return <MarkdownVideo key={videoSrc} src={videoSrc} alt={label} fallback={fallback} />;
  }
  const resolved = file === undefined ? undefined : fileImages?.resolve(file.path);
  const source =
    resolved === undefined
      ? imageSource(destination, pathImages)
      : { src: resolved, cacheBustable: true };
  if (source === undefined) return <span className={css.imageAlt}>{alt}</span>;
  return (
    <LoadedMarkdownImage
      key={source.src}
      src={source.src}
      cacheBustable={source.cacheBustable}
      alt={alt}
      destination={destination}
      inLink={inLink}
      standalone={standalone && !inLink}
    />
  );
}

function MarkdownVideo({
  src,
  alt,
  fallback,
}: {
  src: string;
  alt: string;
  fallback: ReactNode;
}): ReactNode {
  const [failed, setFailed] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const attachVideoRef = useCallback(
    (node: HTMLVideoElement | null) => {
      const prev = videoRef.current;
      videoRef.current = node;
      if (prev !== null && prev !== node) {
        prev.pause();
        prev.removeAttribute("src");
        prev.load();
      }
      if (node !== null && !node.hasAttribute("src")) {
        node.src = src;
      }
    },
    [src],
  );
  if (failed) return <>{fallback}</>;
  return (
    <video
      ref={attachVideoRef}
      className={css.video}
      src={src}
      controls
      playsInline
      preload="metadata"
      aria-label={alt}
      onError={() => {
        setFailed(true);
      }}
    />
  );
}

function LoadedMarkdownImage({
  src,
  cacheBustable,
  alt,
  destination,
  inLink,
  standalone,
}: {
  src: string;
  cacheBustable: boolean;
  alt: string;
  destination: string;
  inLink: boolean;
  standalone: boolean;
}): ReactNode {
  const { fileImages } = useMarkdownDelegate();
  const labels = fileImages?.labels;
  const preview = inLink ? undefined : fileImages;
  const retryTarget = useContext(ImageRetryTarget);
  const [failed, setFailed] = useState(false);
  const [retryLoad, setRetryLoad] = useState<number | undefined>(undefined);
  const [thumbnailFailedSrc, setThumbnailFailedSrc] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const gallery = useImageLightboxGallery();
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const effectiveSrc =
    cacheBustable && retryLoad !== undefined ? freshImageUrl(src, retryLoad) : src;
  const controlledPreviewEligible = cacheBustable && isControlledSameOriginImageUrl(effectiveSrc);
  const controlledPreview = useControlledImagePreview({
    originalUrl: effectiveSrc,
    enabled: controlledPreviewEligible,
    scopeKey: preview?.scopeKey,
    displayWidthPx: standalone ? 320 : 640,
    maxLongEdgePx: 1280,
  });
  const useThumbnailUrl =
    controlledPreviewEligible &&
    controlledPreview.url !== undefined &&
    thumbnailFailedSrc !== controlledPreview.url;
  const displaySrc = !controlledPreviewEligible
    ? effectiveSrc
    : useThumbnailUrl
      ? controlledPreview.url
      : controlledPreview.fallbackToDirect || thumbnailFailedSrc !== null
        ? effectiveSrc
        : undefined;
  const observeRef = controlledPreview.observeRef;
  const attachButtonRef = useCallback(
    (node: HTMLButtonElement | null) => {
      buttonRef.current = node;
      observeRef(node);
    },
    [observeRef],
  );
  const retry = () => {
    setThumbnailFailedSrc(null);
    setRetryLoad(nextImageLoad());
    setFailed(false);
  };
  const { imgRef, ref, loading, className } = useInlineImage(displaySrc, () => {
    if (useThumbnailUrl && controlledPreview.url !== undefined) {
      setThumbnailFailedSrc(controlledPreview.url);
    } else if (cacheBustable && retryLoad === undefined && !/^(?:data|blob):/iu.test(src)) {
      retry();
    } else {
      setFailed(true);
    }
  });
  const close = useCallback(() => {
    setOpen(false);
  }, []);
  if (failed) {
    // Portal events still bubble through the React link, including file-link shortcuts.
    const stopLinkEvent = (event: SyntheticEvent) => {
      if (inLink) event.stopPropagation();
    };
    const action = labels?.retry && (
      <Button
        variant="outline"
        className={css.imageRetry}
        aria-label={inLink && alt ? `${labels.retry} ${alt}` : undefined}
        onKeyDown={stopLinkEvent}
        onContextMenu={stopLinkEvent}
        onClick={(event) => {
          stopLinkEvent(event);
          retry();
        }}
      >
        {labels.retry}
      </Button>
    );
    return (
      <span className={css.imageAlt}>
        {labels && `${labels.failed} · `}
        {alt || destination}
        {inLink ? retryTarget && createPortal(action, retryTarget) : action}
      </span>
    );
  }
  const img = (
    <img
      key={displaySrc}
      ref={ref}
      className={clsx(css.image, className)}
      src={displaySrc}
      alt={alt}
      loading="lazy"
      decoding="async"
      referrerPolicy="no-referrer"
    />
  );
  const placeholder = loading && (
    <InlineImageLoading label={labels?.loading ?? alt} compact={!standalone || !preview} />
  );
  const inline = !standalone && clsx(css.imageInline, loading && css.imageInlineLoading);
  if (preview === undefined) {
    return (
      <span
        ref={observeRef}
        className={clsx(css.imageFrame, inline, standalone && loading && css.imageFrameLoading)}
        aria-busy={loading || undefined}
      >
        {placeholder}
        {img}
      </span>
    );
  }
  return (
    <>
      <button
        ref={attachButtonRef}
        type="button"
        className={clsx(
          css.imageButton,
          standalone && css.imageButtonStandalone,
          inline,
          standalone && loading && css.imageButtonLoading,
        )}
        title={loading ? preview.labels.loading : preview.labels.open}
        aria-label={
          loading
            ? preview.labels.loading
            : alt
              ? `${preview.labels.open}: ${alt}`
              : preview.labels.open
        }
        aria-busy={loading || undefined}
        onClick={() => {
          if (loading) return;
          if (
            gallery !== null &&
            gallery.openImage({
              key: `url:${normalizeLightboxImageUrl(effectiveSrc)}`,
              src: effectiveSrc,
              alt,
              fileName: alt || destination,
              returnFocusTarget: buttonRef.current,
              fallbackEntry: {
                key: `url:${normalizeLightboxImageUrl(effectiveSrc)}`,
                src: effectiveSrc,
                thumbnailSrc: useThumbnailUrl ? displaySrc : undefined,
                alt,
                fileName: alt || destination,
                returnFocusTarget: buttonRef.current,
                onInsert:
                  preview.onInsertAnnotatedImage === null
                    ? null
                    : (preview.onInsertAnnotatedImage ??
                      ((file) => routeAnnotatedFileToComposer(file, imgRef.current))),
              },
            })
          ) {
            return;
          }
          setOpen(true);
        }}
      >
        {placeholder}
        {img}
      </button>
      {gallery === null && (
        <ImageLightbox
          open={open}
          src={effectiveSrc}
          thumbnailSrc={useThumbnailUrl ? displaySrc : undefined}
          alt={alt}
          labels={preview.labels}
          onClose={close}
          annotate={{
            fileName: alt || destination,
            onInsert:
              preview.onInsertAnnotatedImage === null
                ? undefined
                : (preview.onInsertAnnotatedImage ??
                  ((file) => routeAnnotatedFileToComposer(file, imgRef.current))),
          }}
        />
      )}
    </>
  );
}

/** The bracketed source text a reference reverts to when its definition is missing. */
function referenceSuffix(node: Md.LinkReference | Md.ImageReference): string {
  if (node.referenceType === "collapsed") return "][]";
  if (node.referenceType === "full") return `][${node.label ?? node.identifier}]`;
  return "]";
}

function renderLinkReference(
  node: Md.LinkReference,
  key: Key,
  context: MarkdownRenderContext,
): ReactNode {
  const definition = context.targets.definitions.get(node.identifier.toUpperCase());
  if (definition === undefined) {
    // The grammar only emits references whose definitions exist somewhere in
    // the same parse, but incremental segments and hand-built trees may still
    // present unresolved ones: revert to the bracketed source text — which is
    // not an anchor, so mentions inside it stay live.
    return (
      <Fragment key={key}>
        {"["}
        {renderChildren(node.children, context)}
        {referenceSuffix(node)}
      </Fragment>
    );
  }
  return renderLinkNode(definition.url, node.children, key, context);
}

function renderImageReference(
  node: Md.ImageReference,
  key: Key,
  context: MarkdownRenderContext,
): ReactNode {
  const definition = context.targets.definitions.get(node.identifier.toUpperCase());
  if (definition === undefined) return `![${node.alt ?? ""}${referenceSuffix(node)}`;
  return renderImage(definition.url, node.alt ?? "", key, context);
}

function renderFootnoteReference(
  node: Md.FootnoteReference,
  key: Key,
  context: MarkdownRenderContext,
): ReactNode {
  const id = node.identifier.toUpperCase();
  const seen = context.footnoteCounts.get(id);
  if (seen === undefined) context.footnoteOrder.push(id);
  context.footnoteCounts.set(id, (seen ?? 0) + 1);
  // The in-page anchor fails the protocol allowlist, so only the numbered
  // superscript renders (matching the replaced pipeline's unwrapped link).
  return <sup key={key}>{String(context.footnoteOrder.indexOf(id) + 1)}</sup>;
}

/**
 * Render the trailing footnote section for every footnote referenced during
 * the pass, in first-reference order, with one plain-text back-reference
 * marker per rendered reference.
 * @param context - The pass state after all blocks rendered.
 * @returns The section, or null when no referenced footnote has a definition.
 */
export function renderFootnoteSection(context: MarkdownRenderContext): ReactNode | null {
  const items: ReactNode[] = [];
  for (const id of context.footnoteOrder) {
    const definition = context.targets.footnotes.get(id);
    if (definition === undefined) continue;
    const count = context.footnoteCounts.get(id) ?? 0;
    const backrefs: ReactNode[] = [];
    for (let reference = 1; reference <= count; reference++) {
      if (backrefs.length > 0) backrefs.push(" ");
      backrefs.push("↩");
      if (reference > 1) backrefs.push(<sup key={`re-${reference}`}>{String(reference)}</sup>);
    }
    const entries = renderBlockEntries(definition.children, context);
    const tail = entries[entries.length - 1];
    const body: ReactNode[] = entries.map((entry, index) =>
      "paragraph" in entry ? (
        <p key={`p-${index}`}>
          {entry.paragraph}
          {entry === tail && <> {backrefs}</>}
        </p>
      ) : (
        entry.element
      ),
    );
    // Without a trailing paragraph the back-references join the block list
    // itself (and pick up the wrap newlines), as in the replaced pipeline.
    if (tail === undefined || !("paragraph" in tail)) body.push(...backrefs);
    items.push(
      <li key={id} id={`user-content-fn-${normalizeUri(id.toLowerCase())}`}>
        {wrapBlockChildren(body, true)}
      </li>,
    );
  }
  if (items.length === 0) return null;
  return (
    <section key="footnotes" data-footnotes className="footnotes">
      <h2 id="footnote-label" className="sr-only">
        {context.labels.footnotes}
      </h2>
      <ol>{items}</ol>
    </section>
  );
}
