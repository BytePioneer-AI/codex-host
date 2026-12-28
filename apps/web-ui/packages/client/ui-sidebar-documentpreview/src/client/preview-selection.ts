/**
 * Document-preview selection helpers: 1-based line-range resolution, compact
 * file-location formatting, and delivery to the composer that owns the preview.
 */
import type { ObservableSnapshot } from "@deepseek-ai/dsh-client-store";
import type { SelectionAnnotationDraft } from "@deepseek-ai/dsh-client-ui-primitives";

/** Cancelable window event consumed by fullscreen preview floating chat when active. */
export const PREVIEW_QUOTE_ASK_EVENT = "codexhost:preview-quote-ask" as const;

export interface PreviewLineRange {
  readonly startLine: number;
  readonly endLine: number;
}

export interface PreviewQuoteAskDetail {
  readonly text: string;
  readonly filePath: string;
  readonly startLine?: number;
  readonly endLine?: number;
  readonly annotation?: string;
  readonly action: "ask";
}

/**
 * A panel may borrow a Session to read files while owning a different draft.
 * null selects ordinary chat, undefined means the panel has no ready destination.
 */
export interface PreviewPanelComposer extends ObservableSnapshot<string | null | undefined> {
  add(owner: string, sessionId: string, draft: SelectionAnnotationDraft): boolean;
}

export interface PreviewResponseAnnotationSink {
  addResponseAnnotation(
    annotation: SelectionAnnotationDraft,
    options?: { readonly focus: "end" },
  ): unknown;
}

/** Format a 1-based line span as `L5` or `L5-L14`. */
export function formatLineRangeLabel(startLine: number, endLine: number): string {
  const start = Math.max(1, Math.trunc(startLine));
  const end = Math.max(start, Math.trunc(endLine));
  return start === end ? `L${start}` : `L${start}-L${end}`;
}

/**
 * Return a concise display path without absolute filesystem prefixes:
 * relative workspace paths stay intact (`AGENTS.md`, `src/app.ts`), while
 * absolute paths reduce to their basename (`AGENTS.md`).
 */
export function compactPreviewFilePath(filePath: string): string {
  const normalized = filePath.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
  if (normalized === "") return "";
  const isAbsolute = normalized.startsWith("/") || /^[A-Za-z]:\//u.test(normalized);
  if (!isAbsolute) return normalized;
  const slash = normalized.lastIndexOf("/");
  const tail = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  return tail !== "" ? tail : normalized;
}

/** Format `AGENTS.md:L5-L14` (or `AGENTS.md:L5` / `AGENTS.md`) for annotation context. */
export function formatPreviewLocation(filePath: string, range?: PreviewLineRange): string {
  const compactPath = compactPreviewFilePath(filePath);
  const lineLabel =
    range === undefined ? undefined : formatLineRangeLabel(range.startLine, range.endLine);
  if (compactPath !== "" && lineLabel !== undefined) return `${compactPath}:${lineLabel}`;
  return compactPath || lineLabel || "";
}

/**
 * Format a document-preview selection into the native `SelectionAnnotationDraft`
 * consumed by `inputActions.addResponseAnnotation`.
 */
export function formatPreviewAnnotationDraft(params: {
  readonly text: string;
  readonly filePath: string;
  readonly range?: PreviewLineRange | undefined;
  readonly annotation?: string | undefined;
}): SelectionAnnotationDraft {
  const trimmedText = params.text.trim();
  const location = formatPreviewLocation(params.filePath, params.range);
  const text = location !== "" ? `${location}\n${trimmedText}` : trimmedText;
  const trimmedAnnotation = params.annotation?.trim();
  return trimmedAnnotation !== undefined && trimmedAnnotation !== ""
    ? { text, annotation: trimmedAnnotation }
    : { text };
}

function elementOf(node: Node): Element | null {
  return node.nodeType === 1 ? (node as Element) : node.parentElement;
}

function isRangeEndAtElementStart(el: Element, range: Range): boolean {
  if (range.endOffset !== 0) return false;
  let node: Node | null = range.endContainer;
  while (node !== null && node !== el) {
    if (node.previousSibling !== null) return false;
    node = node.parentNode;
  }
  return node === el;
}

function isRangeStartAtElementEnd(el: Element, range: Range): boolean {
  const endLimit =
    range.startContainer.nodeType === 3
      ? (range.startContainer.nodeValue?.length ?? 0)
      : range.startContainer.childNodes.length;
  if (range.startOffset < endLimit) return false;
  let node: Node | null = range.startContainer;
  while (node !== null && node !== el) {
    if (node.nextSibling !== null) return false;
    node = node.parentNode;
  }
  return node === el;
}

function isMarkdownPreviewContainer(container: HTMLElement | null, range?: Range | null): boolean {
  if (container === null) return false;
  if (
    container.matches("[data-document-markdown]") ||
    container.querySelector("[data-document-markdown]") !== null
  ) {
    return true;
  }
  if (range === null || range === undefined) return false;
  const startEl = elementOf(range.startContainer);
  const endEl = elementOf(range.endContainer);
  return (
    (startEl?.closest("[data-document-markdown]") !== null &&
      startEl?.closest("[data-document-markdown]") !== undefined) ||
    (endEl?.closest("[data-document-markdown]") !== null &&
      endEl?.closest("[data-document-markdown]") !== undefined)
  );
}

/** Resolve the 1-based line span of a selection inside `TextBody` or `CodeBody` (omitted for rendered `MarkdownBody`). */
export function resolvePreviewSelectionLineRange(
  container: HTMLElement | null,
  range: Range | null | undefined,
  selectedText: string,
  fullText?: string,
): PreviewLineRange | undefined {
  // Rendered Markdown has no 1-to-1 DOM-to-source line mapping (fenced code blocks
  // inside Markdown would otherwise report fence-local `.line` indices).
  if (isMarkdownPreviewContainer(container, range)) {
    return undefined;
  }

  if (container !== null && range !== null && range !== undefined) {
    const startEl = elementOf(range.startContainer);
    const endEl = elementOf(range.endContainer);

    // 1. Plain TextBody exposes `[data-textpreview-line="N"]`.
    const plainLines = Array.from(
      container.querySelectorAll<HTMLElement>("[data-textpreview-line]"),
    );
    if (plainLines.length > 0) {
      const plainStart = startEl?.closest<HTMLElement>("[data-textpreview-line]") ?? null;
      const plainEnd = endEl?.closest<HTMLElement>("[data-textpreview-line]") ?? null;
      let first = Infinity;
      let last = -Infinity;
      for (const el of plainLines) {
        if (!range.intersectsNode(el)) continue;
        if (el === plainStart && plainStart !== plainEnd && isRangeStartAtElementEnd(el, range)) {
          continue;
        }
        if (el === plainEnd && plainStart !== plainEnd && isRangeEndAtElementStart(el, range)) {
          continue;
        }
        const lineNum = Number(el.getAttribute("data-textpreview-line"));
        if (Number.isSafeInteger(lineNum) && lineNum >= 1) {
          if (lineNum < first) first = lineNum;
          if (lineNum > last) last = lineNum;
        }
      }
      if (Number.isFinite(first) && Number.isFinite(last)) {
        return { startLine: first, endLine: Math.max(first, last) };
      }
    }

    // 2. Full-source CodeBody (`[data-code-preview]`) renders one `<span class="line">` per source line.
    const codeRoot = container.matches("[data-code-preview]")
      ? container
      : container.querySelector<HTMLElement>("[data-code-preview]");
    const pre = codeRoot?.querySelector("pre") ?? null;
    if (pre !== null) {
      const lineEls = Array.from(pre.querySelectorAll<HTMLElement>(".line"));
      if (lineEls.length > 0) {
        const startLineEl = startEl?.closest<HTMLElement>(".line") ?? null;
        const endLineEl = endEl?.closest<HTMLElement>(".line") ?? null;
        let first = -1;
        let last = -1;
        for (let i = 0; i < lineEls.length; i += 1) {
          const lineEl = lineEls[i];
          if (lineEl === undefined || !range.intersectsNode(lineEl)) continue;
          if (
            lineEl === startLineEl &&
            startLineEl !== endLineEl &&
            isRangeStartAtElementEnd(lineEl, range)
          ) {
            continue;
          }
          if (
            lineEl === endLineEl &&
            startLineEl !== endLineEl &&
            isRangeEndAtElementStart(lineEl, range)
          ) {
            continue;
          }
          if (first < 0) first = i + 1;
          last = i + 1;
        }
        if (first > 0) return { startLine: first, endLine: Math.max(first, last) };
      }
    }
  }

  // 3. Fallback: match selected text only when it occurs unambiguously once in the loaded source.
  const normalizedSelected = selectedText.replace(/\r\n?/gu, "\n").trim();
  if (fullText !== undefined && normalizedSelected !== "") {
    const normalizedFull = fullText.replace(/\r\n?/gu, "\n");
    const idx = normalizedFull.indexOf(normalizedSelected);
    if (idx >= 0 && normalizedFull.indexOf(normalizedSelected, idx + 1) < 0) {
      const startLine = normalizedFull.slice(0, idx).split("\n").length;
      const lineSpan = normalizedSelected.split("\n").length;
      return { startLine, endLine: startLine + Math.max(0, lineSpan - 1) };
    }
  }

  return undefined;
}

/** A panel owns both acceptance and refusal. Ordinary chat keeps fullscreen-first delivery. */
export function deliverPreviewSelection(params: {
  readonly draft: SelectionAnnotationDraft;
  readonly filePath: string;
  readonly range?: PreviewLineRange | undefined;
  readonly dispatchEvent?: ((event: CustomEvent<PreviewQuoteAskDetail>) => boolean) | undefined;
  readonly inputActions?: PreviewResponseAnnotationSink | undefined;
  readonly destination?:
    | {
        readonly composer: PreviewPanelComposer;
        readonly owner: string | null | undefined;
        readonly sessionId: string;
      }
    | undefined;
}): boolean {
  const trimmedText = params.draft.text.trim();
  if (trimmedText === "") return false;

  const trimmedAnnotation = params.draft.annotation?.trim();
  const annotation =
    trimmedAnnotation !== undefined && trimmedAnnotation !== "" ? trimmedAnnotation : undefined;
  const compactPath = compactPreviewFilePath(params.filePath);

  const payload = formatPreviewAnnotationDraft({
    text: trimmedText,
    filePath: compactPath,
    range: params.range,
    annotation,
  });
  const destination = params.destination;
  if (destination) {
    const { composer, owner, sessionId } = destination;
    if (owner === undefined || composer.getSnapshot() !== owner) return false;
    if (owner !== null) return composer.add(owner, sessionId, payload);
  }

  const detail: PreviewQuoteAskDetail = {
    text: trimmedText,
    filePath: compactPath,
    ...(params.range !== undefined
      ? { startLine: params.range.startLine, endLine: params.range.endLine }
      : {}),
    ...(annotation !== undefined ? { annotation } : {}),
    action: "ask",
  };

  const dispatch =
    params.dispatchEvent ??
    (typeof window !== "undefined" ? (event) => window.dispatchEvent(event) : undefined);

  if (dispatch !== undefined) {
    const event = new CustomEvent<PreviewQuoteAskDetail>(PREVIEW_QUOTE_ASK_EVENT, {
      cancelable: true,
      detail,
    });
    const notPrevented = dispatch(event);
    if (!notPrevented || event.defaultPrevented) {
      return true;
    }
  }

  if (params.inputActions === undefined) return false;
  return params.inputActions.addResponseAnnotation(payload, { focus: "end" }) !== undefined;
}
