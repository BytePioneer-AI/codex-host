/**
 * Untrusted assistant-Markdown renderer over the direct mdast pipeline:
 * `parse.ts` grammars, the incremental streaming parser, and `render.tsx`.
 * While a message streams, all but the trailing two blocks freeze as cached
 * React elements and only the source tail behind them re-parses per chunk,
 * so per-chunk work tracks the tail size instead of the whole reply. Frozen
 * blocks keep their source-offset keys when they cross the freeze boundary,
 * so React reconciles instead of remounting. Known deviation while
 * streaming: a reference-style link or footnote whose definition sits on the
 * other side of the freeze boundary renders literally until the settled
 * full parse self-heals it.
 */

import { memo, useMemo, useRef } from "react";
import type { ReactNode } from "react";
import clsx from "clsx";
import { copyKatexAsTex } from "./copy-tex.ts";
import { IncrementalMarkdownParser } from "./incremental.ts";
import { planLocalImagePreviews } from "./local-image-previews.ts";
import { useMarkdownDelegate } from "./MarkdownDelegate.tsx";
import { parseGfm, parseGfmWithMath } from "./parse.ts";
import {
  collectReferenceTargets,
  createReferenceTargets,
  renderBlocks,
  renderFootnoteSection,
  wrapBlockChildren,
} from "./render.tsx";
import type {
  MarkdownFileMentions,
  MarkdownLabels,
  MarkdownPathImages,
  MarkdownRenderContext,
  MarkdownResponseAnnotations,
  ReferenceTargets,
} from "./render.tsx";
import css from "./MarkdownText.module.css";

export type {
  MarkdownCodeLabels,
  MarkdownFileMentions,
  MarkdownLabels,
  MarkdownPathImages,
  MarkdownResponseAnnotations,
} from "./render.tsx";

/** One settled full render: parse with math, resolve references, append the footnote section. */
function renderSettled(
  text: string,
  labels: MarkdownLabels,
  fileMentions: MarkdownFileMentions | undefined,
  pathImages: MarkdownPathImages | undefined,
  responseAnnotations: MarkdownResponseAnnotations | undefined,
  fileCitations: MarkdownFileMentions | undefined,
  breaks: boolean,
  enableLocalImagePreviews: boolean,
): ReactNode[] {
  const root = parseGfmWithMath(text);
  const targets = createReferenceTargets();
  collectReferenceTargets(root.children, targets);
  const localImagePreviews = enableLocalImagePreviews
    ? planLocalImagePreviews(root, targets.definitions)
    : undefined;
  const context: MarkdownRenderContext = {
    streaming: false,
    breaks,
    labels,
    fileMentions,
    pathImages,
    responseAnnotations,
    fileCitations,
    targets,
    footnoteOrder: [],
    footnoteCounts: new Map(),
    ...(localImagePreviews !== undefined && localImagePreviews.size > 0
      ? { localImagePreviews }
      : {}),
  };
  const blocks = wrapBlockChildren(
    renderBlocks(
      root.children.map((node, index) => ({
        node,
        /* v8 ignore next -- parseFull uses parseGfm, which stamps every top-level node. */
        key: node.position?.start.offset ?? -(index + 1),
      })),
      context,
    ),
    false,
  );
  const section = renderFootnoteSection(context);
  return section === null ? blocks : [...blocks, "\n", section];
}

/**
 * Streaming render state for one growing message: the incremental parser,
 * the frozen blocks' cached elements, and the reference/footnote state their
 * rendering consumed (footnote numbering assigned to frozen references is
 * final, so the tail continues from a copy of it each frame).
 */
class StreamingRenderer {
  private readonly parser = new IncrementalMarkdownParser(parseGfm);
  private generation = -1;
  private frozenCount = 0;
  private frozenElements: ReactNode[] = [];
  private frozenTargets: ReferenceTargets = createReferenceTargets();
  private frozenFootnoteOrder: string[] = [];
  private frozenFootnoteCounts = new Map<string, number>();
  private lastText: string | null = null;
  private lastRendered: ReactNode[] = [];

  /**
   * @param labels - Localized Markdown chrome baked into cached elements; the owner replaces the renderer when it changes.
   * @param responseAnnotations - The Turn's annotation citations, shared by
   * the frozen and tail contexts so a streaming reply resolves them exactly
   * as its settled pass will; the owner replaces the renderer when it changes.
   * @param breaks - Whether single newlines in prose render as `<br />`.
   */
  constructor(
    private readonly labels: MarkdownLabels,
    private readonly responseAnnotations: MarkdownResponseAnnotations | undefined,
    private readonly breaks: boolean,
  ) {}

  /**
   * Render the current accumulated text. Idempotent per text value, so React
   * may re-execute the calling render freely.
   * @param text - The full accumulated markdown source.
   * @returns Frozen elements, re-rendered tail, and the footnote section.
   */
  render(text: string): ReactNode[] {
    if (text === this.lastText) return this.lastRendered;
    const { frozen, tail, generation } = this.parser.update(text);
    if (generation !== this.generation) {
      this.generation = generation;
      this.frozenCount = 0;
      this.frozenElements = [];
      this.frozenTargets = createReferenceTargets();
      this.frozenFootnoteOrder = [];
      this.frozenFootnoteCounts = new Map();
    }
    const newlyFrozen = frozen.slice(this.frozenCount);
    collectReferenceTargets(
      newlyFrozen.map((block) => block.node),
      this.frozenTargets,
    );
    // Targets visible this frame: everything frozen so far plus the current
    // tail parse — a newly frozen block's references resolved against the
    // same parse tree its definitions came from.
    const frameTargets: ReferenceTargets = {
      definitions: new Map(this.frozenTargets.definitions),
      footnotes: new Map(this.frozenTargets.footnotes),
    };
    collectReferenceTargets(
      tail.map((block) => block.node),
      frameTargets,
    );
    if (newlyFrozen.length > 0) {
      const frozenContext: MarkdownRenderContext = {
        streaming: true,
        breaks: this.breaks,
        labels: this.labels,
        fileMentions: undefined,
        pathImages: undefined,
        responseAnnotations: this.responseAnnotations,
        fileCitations: undefined,
        targets: frameTargets,
        footnoteOrder: this.frozenFootnoteOrder,
        footnoteCounts: this.frozenFootnoteCounts,
      };
      // Separator newlines are cached alongside the elements so the
      // assembled children match the settled pipeline's block wrapping.
      const batch = [...this.frozenElements];
      for (const element of renderBlocks(newlyFrozen, frozenContext)) {
        if (batch.length > 0) batch.push("\n");
        batch.push(element);
      }
      this.frozenElements = batch;
      this.frozenCount = frozen.length;
    }
    const tailContext: MarkdownRenderContext = {
      streaming: true,
      breaks: this.breaks,
      labels: this.labels,
      fileMentions: undefined,
      pathImages: undefined,
      responseAnnotations: this.responseAnnotations,
      fileCitations: undefined,
      targets: frameTargets,
      footnoteOrder: [...this.frozenFootnoteOrder],
      footnoteCounts: new Map(this.frozenFootnoteCounts),
    };
    const children = [...this.frozenElements];
    for (const element of renderBlocks(tail, tailContext)) {
      if (children.length > 0) children.push("\n");
      children.push(element);
    }
    const section = renderFootnoteSection(tailContext);
    if (section !== null) children.push("\n", section);
    this.lastText = text;
    this.lastRendered = children;
    return this.lastRendered;
  }
}

/**
 * Render untrusted assistant-authored Markdown as semantic React elements.
 * @param props - Markdown source text preserved by the session projection;
 * `streaming` parses incrementally across chunks and highlights fences as
 * they grow (each fence re-tokenizes only appended text; TeX stays literal
 * until the finalize swap so incomplete formulae never flash errors);
 * `breaks` renders single newlines inside prose as `<br />` (off by default
 * for document previews, enabled for chat replies);
 * `labels` forwards localized fence and footnote chrome — pass a
 * reference-stable object (memoized per locale revision), because a new
 * identity discards the streaming render cache mid-message. `fileMentions`
 * links inline-code tokens its resolver recognizes as real files, and
 * `pathImages` rewrites image destinations that are local file paths into
 * displayable URLs its resolver vouches for. Those two vocabularies are the
 * single streaming gate — they apply to settled renders only, because a
 * streaming message's vocabulary is not final and frozen cached elements
 * must not bake in handlers that could go stale. A surrounding
 * `MarkdownDelegateProvider` can delegate ordinary HTTP(S) activation while
 * modified clicks retain native behavior. `variant="compact"` uses secondary
 * text sizing, uniform bold headings, and tight block spacing; the default
 * `body` variant uses the full document typography.
 * The provider's `openFile` enables local Markdown links in settled messages,
 * including `#L24` and `#L24-L30` destinations (ranges open at their first line).
 * @returns A GFM document with TeX math rendered through KaTeX; raw HTML and
 * unsafe protocols are disabled. Local links without an opener remain text;
 * absolute HTTP(S) images render directly.
 */
export const MarkdownText = memo(function MarkdownText({
  text,
  streaming = false,
  breaks = false,
  localImagePreviews = false,
  labels,
  fileMentions,
  pathImages,
  responseAnnotations,
  fileCitations,
  variant = "body",
}: {
  text: string;
  streaming?: boolean;
  breaks?: boolean;
  /** Opt-in automatic inline previews beneath paragraphs, list items, and tables for local image links. */
  localImagePreviews?: boolean;
  labels: MarkdownLabels;
  fileMentions?: MarkdownFileMentions | undefined;
  pathImages?: MarkdownPathImages | undefined;
  responseAnnotations?: MarkdownResponseAnnotations | undefined;
  /** Harness file citations: opens `:codex-file-citation{path="..."}` markers; absent keeps the marker text. */
  fileCitations?: MarkdownFileMentions | undefined;
  variant?: "body" | "compact";
}) {
  const { fileImages } = useMarkdownDelegate();
  const enableLocalImagePreviews = localImagePreviews && !streaming && fileImages !== undefined;
  const streamRef = useRef<StreamingRenderer | null>(null);
  const streamLabelsRef = useRef<MarkdownLabels>(labels);
  const streamAnnotationsRef = useRef<MarkdownResponseAnnotations | undefined>(responseAnnotations);
  const streamBreaksRef = useRef<boolean>(breaks);
  const children = useMemo(() => {
    if (!streaming) {
      streamRef.current = null;
      return renderSettled(
        text,
        labels,
        fileMentions,
        pathImages,
        responseAnnotations,
        fileCitations,
        breaks,
        enableLocalImagePreviews,
      );
    }
    if (
      streamRef.current === null ||
      streamLabelsRef.current !== labels ||
      streamAnnotationsRef.current !== responseAnnotations ||
      streamBreaksRef.current !== breaks
    ) {
      streamRef.current = new StreamingRenderer(labels, responseAnnotations, breaks);
      streamLabelsRef.current = labels;
      streamAnnotationsRef.current = responseAnnotations;
      streamBreaksRef.current = breaks;
    }
    return streamRef.current.render(text);
  }, [
    text,
    streaming,
    breaks,
    enableLocalImagePreviews,
    labels,
    fileMentions,
    pathImages,
    responseAnnotations,
    fileCitations,
  ]);
  return (
    <div
      className={clsx(css.markdown, variant === "compact" && css.compact)}
      data-markdown-variant={variant === "compact" ? variant : undefined}
      onCopy={(event) => {
        copyKatexAsTex(event.nativeEvent, event.currentTarget);
      }}
    >
      {children}
    </div>
  );
});
