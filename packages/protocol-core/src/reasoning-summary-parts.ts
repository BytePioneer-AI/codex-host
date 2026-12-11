/**
 * Codex previews the newest Reasoning summary part, and GPT parts open with a
 * bold title line. Host Reasoning text is split the same way: one part per
 * paragraph, with an untitled paragraph's first sentence lifted into its title.
 * Once the Harness writes its own `**Title**` paragraphs, untitled paragraphs
 * stay in the latest titled part instead.
 */

const FENCE = /^(?:`{3,}|~{3,})/u;
/** An open paragraph that may still become a title or a code fence. */
const UNDECIDED = /^(?:\*|`{1,2}|~{1,2})$/u;
const BLOCK_MARKER = /^(?:[-*+]|\d{1,9}[.)]|#{1,6}|>)[ \t]+/u;
const SENTENCE_END = /[.!?](?=\s)|[。！？]|\n/gu;
/** A "." after a lone number, a single letter or a dotted abbreviation ends no sentence. */
const ABBREVIATION = /(?:^|[\s([])(?:\d+|\p{L}|(?:\p{L}\.)+\p{L}|mrs?|ms|dr|vs|cf)$/iu;
const KEPT_TERMINATOR = /^[!?！？]$/u;
/** Per UTF-16 unit; a surrogate pair therefore counts 2 like other wide characters. */
const WIDE =
  /[\u1100-\u115f\u2e80-\u303e\u3041-\u33ff\u3400-\u4dbf\u4e00-\u9fff\ua000-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u;
/** Title budget in display columns. */
const TITLE_MAX = 60;
const WHITESPACE_CHAR = /^\s$/u;

export type ReasoningSummaryOp =
  | { readonly type: "partAdded"; readonly summaryIndex: number }
  | { readonly type: "textDelta"; readonly summaryIndex: number; readonly delta: string };

export interface IncrementalReasoningDeltaResult {
  readonly outputDelta: string;
  readonly summaryOps: ReasoningSummaryOp[];
}

function lastNonNewlineIndex(text: string): number {
  let index = text.length - 1;
  while (index >= 0) {
    const code = text.charCodeAt(index);
    if (code !== 0x0a && code !== 0x0d) return index;
    index -= 1;
  }
  return -1;
}

function firstNonWhitespaceIndex(text: string): number {
  for (let index = 0; index < text.length; index += 1) {
    if (!WHITESPACE_CHAR.test(text[index]!)) return index;
  }
  return -1;
}

function lastNonWhitespaceIndex(text: string): number {
  for (let index = text.length - 1; index >= 0; index -= 1) {
    if (!WHITESPACE_CHAR.test(text[index]!)) return index;
  }
  return -1;
}

/**
 * Incremental O(N) reasoning projector that scans only newly appended text.
 * Emits the exact same summary parts and deltas as repeated calls to
 * {@link reasoningSummaryParts} without rescanning earlier paragraphs or parts.
 */
export class IncrementalReasoningSummary {
  #pendingNewlines = "";
  #fence: string | undefined;
  #openLine = "";
  #openStatus: "empty" | "undecided" | "streaming" = "empty";
  #openRaw = "";
  #openPartIndex = -1;
  #openNeedsBodySeparator = false;
  #openPendingTrailWs = "";
  #titled = false;
  readonly #partChunks: string[][] = [];

  /** Materialized summary parts published so far. */
  parts(): string[] {
    return this.#partChunks.map((chunks) => {
      if (chunks.length === 0) return "";
      if (chunks.length === 1) return chunks[0]!;
      const joined = chunks.join("");
      chunks.length = 0;
      chunks.push(joined);
      return joined;
    });
  }

  /** Append raw reasoning text and return the display output delta plus incremental summary ops. */
  append(chunk: string): IncrementalReasoningDeltaResult {
    if (chunk.length === 0) return { outputDelta: "", summaryOps: [] };
    const lastNonNl = lastNonNewlineIndex(chunk);
    if (lastNonNl === -1) {
      this.#pendingNewlines += chunk;
      return { outputDelta: "", summaryOps: [] };
    }
    const outputDelta = this.#pendingNewlines + chunk.slice(0, lastNonNl + 1);
    this.#pendingNewlines = chunk.slice(lastNonNl + 1);
    const summaryOps: ReasoningSummaryOp[] = [];
    this.#consumeDisplayDelta(outputDelta, summaryOps);
    return { outputDelta, summaryOps };
  }

  /** Flush any held open paragraph when the reasoning Item completes. */
  flush(): ReasoningSummaryOp[] {
    const summaryOps: ReasoningSummaryOp[] = [];
    this.#closeOpenParagraph(summaryOps);
    return summaryOps;
  }

  #consumeDisplayDelta(delta: string, ops: ReasoningSummaryOp[]): void {
    let start = 0;
    while (start < delta.length) {
      const nl = delta.indexOf("\n", start);
      if (nl === -1) {
        const segment = delta.slice(start);
        this.#openLine += segment;
        this.#feedOpenSegment(segment, ops);
        return;
      }
      const lineSegment = delta.slice(start, nl);
      const completeLine = this.#openLine + lineSegment;
      this.#openLine = "";
      const trimmed = completeLine.trim();
      if (this.#fence === undefined && !trimmed) {
        // A blank line outside a code fence closes the previous paragraph.
        this.#closeOpenParagraph(ops);
      } else {
        this.#feedOpenSegment(`${lineSegment}\n`, ops);
        const marker = FENCE.exec(trimmed)?.[0];
        if (this.#fence === undefined) this.#fence = marker;
        else if (
          marker === trimmed &&
          marker[0] === this.#fence[0] &&
          marker.length >= this.#fence.length
        ) {
          this.#fence = undefined;
        }
      }
      start = nl + 1;
    }
  }

  #feedOpenSegment(segment: string, ops: ReasoningSummaryOp[]): void {
    if (segment.length === 0) return;
    if (this.#openStatus === "streaming") {
      this.#appendStreamingSegment(segment, ops);
      return;
    }
    if (this.#openStatus === "empty") {
      const first = firstNonWhitespaceIndex(segment);
      if (first === -1) return;
      this.#openStatus = "undecided";
      this.#openRaw = segment.slice(first);
    } else {
      this.#openRaw += segment;
    }
    const lastNonWs = lastNonWhitespaceIndex(this.#openRaw);
    if (lastNonWs === -1) return;
    const paragraph = this.#openRaw.slice(0, lastNonWs + 1);
    const trailingWs = this.#openRaw.slice(lastNonWs + 1);
    this.#tryDecideOpenParagraph(paragraph, trailingWs, ops);
  }

  #tryDecideOpenParagraph(paragraph: string, trailingWs: string, ops: ReasoningSummaryOp[]): void {
    if (UNDECIDED.test(paragraph)) return;
    if (paragraph.startsWith("**")) {
      const index = this.#startPart(paragraph, ops);
      this.#titled = true;
      this.#enterStreaming(index, false, trailingWs);
      return;
    }
    if (this.#partChunks.length > 0 && (this.#titled || FENCE.test(paragraph))) {
      const index = this.#partChunks.length - 1;
      this.#appendToPart(index, `\n\n${paragraph}`, ops);
      this.#enterStreaming(index, false, trailingWs);
      return;
    }
    if (FENCE.test(paragraph)) {
      const index = this.#startPart(paragraph, ops);
      this.#enterStreaming(index, false, trailingWs);
      return;
    }
    const synthesized = synthesizeOpenParagraph(paragraph);
    if (!synthesized) return;
    const index = this.#startPart(synthesized.initialText, ops);
    this.#enterStreaming(index, synthesized.needsBodySeparator, trailingWs);
  }

  #enterStreaming(partIndex: number, needsBodySeparator: boolean, trailingWs: string): void {
    this.#openStatus = "streaming";
    this.#openPartIndex = partIndex;
    this.#openNeedsBodySeparator = needsBodySeparator;
    this.#openPendingTrailWs = needsBodySeparator ? "" : trailingWs;
    this.#openRaw = "";
  }

  #appendStreamingSegment(segment: string, ops: ReasoningSummaryOp[]): void {
    if (this.#openNeedsBodySeparator) {
      const first = firstNonWhitespaceIndex(segment);
      if (first === -1) return;
      const last = lastNonWhitespaceIndex(segment);
      const core = segment.slice(first, last + 1);
      this.#openNeedsBodySeparator = false;
      this.#openPendingTrailWs = segment.slice(last + 1);
      this.#appendToPart(this.#openPartIndex, `\n\n${core}`, ops);
      return;
    }
    const last = lastNonWhitespaceIndex(segment);
    if (last === -1) {
      this.#openPendingTrailWs += segment;
      return;
    }
    const delta = this.#openPendingTrailWs + segment.slice(0, last + 1);
    this.#openPendingTrailWs = segment.slice(last + 1);
    if (delta.length > 0) {
      this.#appendToPart(this.#openPartIndex, delta, ops);
    }
  }

  #closeOpenParagraph(ops: ReasoningSummaryOp[]): void {
    if (this.#openStatus === "undecided") {
      const paragraph = this.#openRaw.trim();
      if (paragraph) {
        if (paragraph.startsWith("**")) {
          this.#startPart(paragraph, ops);
          this.#titled = true;
        } else if (this.#partChunks.length > 0 && (this.#titled || FENCE.test(paragraph))) {
          this.#appendToPart(this.#partChunks.length - 1, `\n\n${paragraph}`, ops);
        } else {
          const part = synthesizedPart(paragraph, false);
          if (part !== undefined) {
            this.#startPart(part, ops);
          }
        }
      }
    }
    this.#openStatus = "empty";
    this.#openRaw = "";
    this.#openPartIndex = -1;
    this.#openNeedsBodySeparator = false;
    this.#openPendingTrailWs = "";
  }

  #startPart(initialText: string, ops: ReasoningSummaryOp[]): number {
    const summaryIndex = this.#partChunks.length;
    this.#partChunks.push(initialText ? [initialText] : []);
    ops.push({ type: "partAdded", summaryIndex });
    if (initialText) {
      ops.push({ type: "textDelta", summaryIndex, delta: initialText });
    }
    return summaryIndex;
  }

  #appendToPart(summaryIndex: number, delta: string, ops: ReasoningSummaryOp[]): void {
    if (!delta) return;
    this.#partChunks[summaryIndex]!.push(delta);
    const last = ops[ops.length - 1];
    if (last && last.type === "textDelta" && last.summaryIndex === summaryIndex) {
      ops[ops.length - 1] = { type: "textDelta", summaryIndex, delta: last.delta + delta };
    } else {
      ops.push({ type: "textDelta", summaryIndex, delta });
    }
  }
}

/**
 * Splits displayed Reasoning text into Codex summary parts.
 *
 * With `complete` false the text may still grow, so only output that later
 * appends cannot change is returned: every returned part is a prefix of the
 * same part computed from any longer text. Live deltas and the completed
 * Item therefore agree, and history projection reproduces the same parts.
 */
export function reasoningSummaryParts(text: string, complete: boolean): string[] {
  const paragraphs = splitParagraphs(text);
  const parts: string[] = [];
  let titled = false;
  for (const [index, raw] of paragraphs.entries()) {
    const paragraph = raw.trim();
    if (!paragraph) continue;
    const open = !complete && index === paragraphs.length - 1;
    if (open && UNDECIDED.test(paragraph)) break;
    if (paragraph.startsWith("**")) {
      parts.push(paragraph);
      titled = true;
    } else if (parts.length > 0 && (titled || FENCE.test(paragraph))) {
      // Body of a Harness-titled part, or a code block continuing the previous part.
      parts[parts.length - 1] += `\n\n${paragraph}`;
    } else {
      const part = synthesizedPart(paragraph, open);
      if (part === undefined) break;
      parts.push(part);
    }
  }
  return parts;
}

/**
 * Splits on blank lines outside code fences. Only complete lines decide a
 * split, so appended text never moves an earlier boundary.
 */
function splitParagraphs(text: string): string[] {
  const lines = text.split("\n");
  const last = lines.pop() ?? "";
  const paragraphs: string[] = [];
  let current: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const trimmed = line.trim();
    if (fence === undefined && !trimmed) {
      paragraphs.push(current.join("\n"));
      current = [];
      continue;
    }
    current.push(line);
    const marker = FENCE.exec(trimmed)?.[0];
    if (fence === undefined) fence = marker;
    else if (marker === trimmed && marker[0] === fence[0] && marker.length >= fence.length) {
      fence = undefined;
    }
  }
  current.push(last);
  paragraphs.push(current.join("\n"));
  return paragraphs;
}

function synthesizeOpenParagraph(
  paragraph: string,
): { readonly initialText: string; readonly needsBodySeparator: boolean } | undefined {
  const stripped = paragraph.replace(BLOCK_MARKER, "");
  const end = sentenceEnd(stripped);
  if (end && width(stripped.slice(0, end.index)) <= TITLE_MAX) {
    const title = cleanTitle(
      stripped.slice(0, end.index) + (KEPT_TERMINATOR.test(end[0]) ? end[0] : ""),
    );
    if (!title) return { initialText: paragraph, needsBodySeparator: false };
    const body = stripped.slice(end.index + end[0].length).trim();
    return body
      ? { initialText: `**${title}**\n\n${body}`, needsBodySeparator: false }
      : { initialText: `**${title}**`, needsBodySeparator: true };
  }
  if (!end && width(stripped.slice(0, -1)) <= TITLE_MAX) return undefined;
  const title = cleanTitle(truncatedTitle(stripped));
  return {
    initialText: title ? `**${title}…**\n\n${paragraph}` : paragraph,
    needsBodySeparator: false,
  };
}

/** Returns undefined while an open paragraph's title cannot be decided yet. */
function synthesizedPart(paragraph: string, open: boolean): string | undefined {
  // A code block keeps its fence line intact; it never becomes a title.
  if (FENCE.test(paragraph)) return paragraph;
  const stripped = paragraph.replace(BLOCK_MARKER, "");
  // A closed paragraph ends its first sentence at the latest.
  const source = open ? stripped : `${stripped}\n`;
  const end = sentenceEnd(source);
  if (end && width(source.slice(0, end.index)) <= TITLE_MAX) {
    const title = cleanTitle(
      source.slice(0, end.index) + (KEPT_TERMINATOR.test(end[0]) ? end[0] : ""),
    );
    if (!title) return paragraph;
    const body = source.slice(end.index + end[0].length).trim();
    return body ? `**${title}**\n\n${body}` : `**${title}**`;
  }
  // A later sentence end sits at or after the last character; hold while it could still fit.
  if (!end && width(source.slice(0, -1)) <= TITLE_MAX) return undefined;
  const title = cleanTitle(truncatedTitle(source));
  return title ? `**${title}…**\n\n${paragraph}` : paragraph;
}

function sentenceEnd(source: string): RegExpExecArray | undefined {
  for (const match of source.matchAll(SENTENCE_END)) {
    if (match[0] === "." && ABBREVIATION.test(source.slice(0, match.index))) continue;
    return match;
  }
  return undefined;
}

function width(text: string): number {
  let columns = 0;
  for (let index = 0; index < text.length; index += 1) {
    columns += WIDE.test(text.charAt(index)) ? 2 : 1;
  }
  return columns;
}

function truncatedTitle(source: string): string {
  let cut = 0;
  let columns = 0;
  while (cut < source.length) {
    columns += WIDE.test(source.charAt(cut)) ? 2 : 1;
    if (columns > TITLE_MAX) break;
    cut += 1;
  }
  const space = source.lastIndexOf(" ", cut - 1);
  if (space > 0 && width(source.slice(0, space)) >= TITLE_MAX / 2) cut = space;
  const last = source.charCodeAt(cut - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1;
  return source.slice(0, cut);
}

function cleanTitle(title: string): string {
  return title.replaceAll("*", "").trim();
}
