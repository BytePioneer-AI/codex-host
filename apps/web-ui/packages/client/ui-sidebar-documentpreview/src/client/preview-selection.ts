/**
 * Document-preview selection helpers: 1-based line-range resolution, compact
 * file-location formatting, and two-stage delivery (fullscreen floating chat
 * CustomEvent first, then native conversation `addResponseAnnotation`).
 */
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

/** Resolve the 1-based line span of a selection inside `TextBody`, `CodeBody`, or plain text. */
export function resolvePreviewSelectionLineRange(
  container: HTMLElement | null,
  range: Range | null | undefined,
  selectedText: string,
  fullText?: string,
): PreviewLineRange | undefined {
  if (container !== null && range !== null && range !== undefined) {
    const elementOf = (node: Node): Element | null =>
      node.nodeType === 1 ? (node as Element) : node.parentElement;

    const startEl = elementOf(range.startContainer);
    const endEl = elementOf(range.endContainer);

    // 1. Plain TextBody exposes `[data-textpreview-line="N"]`.
    const plainStart = startEl?.closest<HTMLElement>("[data-textpreview-line]");
    const plainEnd = endEl?.closest<HTMLElement>("[data-textpreview-line]");
    if (plainStart !== null && plainStart !== undefined) {
      const startNum = Number(plainStart.getAttribute("data-textpreview-line"));
      const endNum =
        plainEnd !== null && plainEnd !== undefined
          ? Number(plainEnd.getAttribute("data-textpreview-line"))
          : startNum;
      if (Number.isSafeInteger(startNum) && startNum >= 1) {
        const normalizedEnd =
          Number.isSafeInteger(endNum) && endNum >= startNum ? endNum : startNum;
        return { startLine: startNum, endLine: normalizedEnd };
      }
    }

    // 2. CodeBody (CodeBlock) renders one `<span class="line">` per source line.
    const pre = container.querySelector("pre");
    if (pre !== null) {
      const lineEls = Array.from(pre.querySelectorAll<HTMLElement>(".line"));
      if (lineEls.length > 0) {
        const startLineEl = startEl?.closest<HTMLElement>(".line") ?? null;
        const endLineEl = endEl?.closest<HTMLElement>(".line") ?? null;
        const startIdx = startLineEl === null ? -1 : lineEls.indexOf(startLineEl);
        const endIdx = endLineEl === null ? -1 : lineEls.indexOf(endLineEl);
        if (startIdx >= 0) {
          const startLine = startIdx + 1;
          const endLine = endIdx >= startIdx ? endIdx + 1 : startLine;
          return { startLine, endLine };
        }
        let first = -1;
        let last = -1;
        for (let i = 0; i < lineEls.length; i += 1) {
          const lineEl = lineEls[i];
          if (lineEl !== undefined && range.intersectsNode(lineEl)) {
            if (first < 0) first = i + 1;
            last = i + 1;
          }
        }
        if (first > 0) return { startLine: first, endLine: Math.max(first, last) };
      }
    }
  }

  // 3. Fallback: match selected text verbatim inside the loaded document text.
  const normalizedSelected = selectedText.replace(/\r\n?/gu, "\n").trim();
  if (fullText !== undefined && normalizedSelected !== "") {
    const normalizedFull = fullText.replace(/\r\n?/gu, "\n");
    const idx = normalizedFull.indexOf(normalizedSelected);
    if (idx >= 0) {
      const startLine = normalizedFull.slice(0, idx).split("\n").length;
      const lineSpan = normalizedSelected.split("\n").length;
      return { startLine, endLine: startLine + Math.max(0, lineSpan - 1) };
    }
  }

  return undefined;
}

/**
 * Deliver a document-preview selection:
 * 1. Dispatch cancelable `codexhost:preview-quote-ask`; if fullscreen floating chat
 *    handles it (`defaultPrevented`), return `true`.
 * 2. Otherwise attach directly to the main composer's native `responseAnnotations`
 *    via `addResponseAnnotation(..., { focus: "end" })`.
 */
export function deliverPreviewSelection(params: {
  readonly draft: SelectionAnnotationDraft;
  readonly filePath: string;
  readonly range?: PreviewLineRange | undefined;
  readonly dispatchEvent?: ((event: CustomEvent<PreviewQuoteAskDetail>) => boolean) | undefined;
  readonly inputActions?: PreviewResponseAnnotationSink | undefined;
}): boolean {
  const trimmedText = params.draft.text.trim();
  if (trimmedText === "") return false;

  const trimmedAnnotation = params.draft.annotation?.trim();
  const annotation =
    trimmedAnnotation !== undefined && trimmedAnnotation !== "" ? trimmedAnnotation : undefined;
  const compactPath = compactPreviewFilePath(params.filePath);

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
  const payload = formatPreviewAnnotationDraft({
    text: trimmedText,
    filePath: compactPath,
    range: params.range,
    annotation,
  });
  return params.inputActions.addResponseAnnotation(payload, { focus: "end" }) !== undefined;
}
