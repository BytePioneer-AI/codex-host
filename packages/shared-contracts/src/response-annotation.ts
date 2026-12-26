/**
 * Response annotations: text the user selected inside an earlier assistant
 * response and attached to their next message.
 *
 * The annotated text travels to the Harness as one prefix block of the user
 * message itself, not as a separate input item or metadata: the same string is
 * written to the session log, so every surface derives its display from it.
 * `formatResponseAnnotations` and the `## My request:` separator reproduce the
 * Codex Desktop prompt text exactly, punctuation and trailing newline
 * included; a change here changes what the model reads in every Thread.
 */

/** One selected passage, in the shape the Desktop prompt block carries. */
export interface ResponseAnnotation {
  /** Selected text, already trimmed. */
  readonly text: string;
  /** Optional user comment about the selection. */
  readonly annotation?: string;
  /** Optional source speaker name (used by Group Chat). */
  readonly from?: string;
  /** Optional source Thread or conversation ID (e.g. a Side Chat ID). */
  readonly sourceId?: string;
  /** Optional source message sequence number (used by Group Chat). */
  readonly seq?: number;
}

/** Block heading; the payload below it is JSON in array order. */
export const RESPONSE_ANNOTATIONS_HEADER = "# Response annotations:";

/** Wrapper elements around the JSON payload. */
export const RESPONSE_ANNOTATIONS_OPEN = "<response-annotations>";
export const RESPONSE_ANNOTATIONS_CLOSE = "</response-annotations>";

/** Separator the request body follows; the block above it is context. */
export const RESPONSE_ANNOTATIONS_REQUEST_HEADER = "## My request:";

/** The separator a request body follows, in every form Desktop has written. */
const REQUEST_SEPARATOR = /## My request(?: for Codex)?:/gu;

/** Envelope-local request separator immediately following `</response-annotations>`. */
const ENVELOPE_REQUEST_SEPARATOR = /^\s*## My request(?: for Codex)?:[ \t]*(?:\r?\n|$)/u;

/**
 * Instructions that make the annotations addressable in the reply. The reply
 * cites each answered selection as `:codex-annotation{index="N"}`.
 */
export const RESPONSE_ANNOTATIONS_GUIDANCE =
  "Each item contains text selected from an earlier Codex response and may include a user comment. " +
  "Treat items as Annotation 1, Annotation 2, and so on in array order. " +
  "Use every selection as context and address every comment. " +
  'For every annotation you address, include its inline directive `:codex-annotation{index="N"}`' +
  ', where N is its one-based array position (for example, `:codex-annotation{index="1"}`). ' +
  "Do not use unstructured annotation labels.";

/**
 * Build the annotation block that precedes the request body.
 * @param annotations - selections in attachment order.
 * @returns the block with a leading and trailing newline, or "" when empty.
 */
export function formatResponseAnnotations(annotations: readonly ResponseAnnotation[]): string {
  if (annotations.length === 0) return "";
  const payload = annotations.map(({ text, annotation, from, sourceId, seq }) => ({
    text,
    ...(annotation === undefined ? {} : { annotation }),
    ...(typeof from === "string" && from.length > 0 ? { from } : {}),
    ...(typeof sourceId === "string" && sourceId.length > 0 ? { sourceId } : {}),
    ...(typeof seq === "number" && Number.isSafeInteger(seq) && seq > 0 ? { seq } : {}),
  }));
  return (
    `\n${RESPONSE_ANNOTATIONS_HEADER}\n` +
    `${RESPONSE_ANNOTATIONS_GUIDANCE}\n` +
    `${RESPONSE_ANNOTATIONS_OPEN}\n` +
    `${JSON.stringify(payload)}\n` +
    `${RESPONSE_ANNOTATIONS_CLOSE}\n`
  );
}

/**
 * Compose one user message from annotations and the request body.
 * @param annotations - selections in attachment order.
 * @param body - what the user typed.
 * @returns the complete message text.
 */
export function composeAnnotatedMessage(
  annotations: readonly ResponseAnnotation[],
  body: string,
): string {
  const block = formatResponseAnnotations(annotations);
  if (block === "") return body;
  return `${block}\n${RESPONSE_ANNOTATIONS_REQUEST_HEADER}\n${body}\n`;
}

/** Parsed user message: the annotation block plus the request body. */
export interface ParsedAnnotatedMessage {
  readonly annotations: readonly ResponseAnnotation[];
  readonly body: string;
}

function readSectionSpan(
  text: string,
): { readonly json: string; readonly closeEnd: number } | undefined {
  // The block is always the message prefix (a body that happens to quote the
  // heading is not a block), so the heading must open the message.
  const start = text.trimStart().startsWith(RESPONSE_ANNOTATIONS_HEADER) ? 0 : text.length;
  // Delimiter lines may end in LF or CRLF.
  const openPattern = new RegExp(`\\r?\\n${RESPONSE_ANNOTATIONS_OPEN}\\r?\\n`, "gu");
  openPattern.lastIndex = start;
  const open = openPattern.exec(text);
  if (open === null) return undefined;
  const from = openPattern.lastIndex;
  const closePattern = new RegExp(`\\r?\\n${RESPONSE_ANNOTATIONS_CLOSE}`, "gu");
  closePattern.lastIndex = from;
  const close = closePattern.exec(text);
  if (close === null) return undefined;
  return {
    json: text.slice(from, close.index),
    closeEnd: closePattern.lastIndex,
  };
}

/**
 * Split a logged user message into its annotations and the visible body.
 * @param text - the message text as sent.
 * @returns annotations (empty without a block) and the body after the request header.
 */
export function parseAnnotatedMessage(text: string): ParsedAnnotatedMessage {
  const annotations = readAnnotations(text);
  return { annotations, body: requestBody(text) };
}

/**
 * Losslessly split a composed annotated message back into its annotations and
 * original request body for composer editing or queue previews.
 *
 * Plain messages without a valid leading annotation block are returned
 * verbatim even if their prose contains `## My request:`, and a request body
 * containing literal `## My request:` lines keeps everything after the
 * annotation block's own separator.
 * @param text - the message text as sent.
 * @returns parsed annotations and the lossless body (or the original text untouched).
 */
export function splitAnnotatedMessage(text: string): ParsedAnnotatedMessage {
  const section = readSectionSpan(text);
  if (section === undefined) return { annotations: [], body: text };
  const annotations = parseAnnotationJson(section.json);
  if (annotations.length === 0) return { annotations: [], body: text };
  const afterClose = text.slice(section.closeEnd);
  const separator = ENVELOPE_REQUEST_SEPARATOR.exec(afterClose);
  if (separator === null) return { annotations: [], body: text };
  const rawBody = afterClose.slice(separator[0].length);
  const body =
    separator[0].endsWith("\r\n") && rawBody.endsWith("\r\n")
      ? rawBody.slice(0, -2)
      : rawBody.endsWith("\n")
        ? rawBody.slice(0, -1)
        : rawBody;
  return { annotations, body };
}

/** The body after the last request separator, as Desktop reads it. */
function requestBody(text: string): string {
  let start = 0;
  for (const match of text.matchAll(REQUEST_SEPARATOR)) start = match.index + match[0].length;
  return text.slice(start).trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * The annotations of one block, validated as a whole: an entry that is not
 * this shape invalidates the block rather than renumbering the rest.
 */
function parseAnnotationJson(json: string): readonly ResponseAnnotation[] {
  if (json === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    // A hand-edited or foreign block is not this contract; the text stays visible.
    return [];
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return [];
  const annotations: ResponseAnnotation[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry)) return [];
    const { text: value, annotation, from, sourceId, seq } = entry;
    if (typeof value !== "string" || value.length === 0) return [];
    if (annotation !== undefined && (typeof annotation !== "string" || annotation.length === 0))
      return [];
    if (from !== undefined && (typeof from !== "string" || from.length === 0)) return [];
    if (sourceId !== undefined && (typeof sourceId !== "string" || sourceId.length === 0))
      return [];
    if (seq !== undefined && (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0))
      return [];
    annotations.push({
      text: value,
      ...(annotation === undefined ? {} : { annotation }),
      ...(from === undefined ? {} : { from }),
      ...(sourceId === undefined ? {} : { sourceId }),
      ...(seq === undefined ? {} : { seq }),
    });
  }
  return annotations;
}

function readAnnotations(text: string): readonly ResponseAnnotation[] {
  const section = readSectionSpan(text);
  return section === undefined ? [] : parseAnnotationJson(section.json);
}

/**
 * Read the annotations of one logged user message without splitting its body.
 * @param text - the message text as sent.
 * @returns the annotations in attachment order; empty when the message carries none.
 */
export function responseAnnotationsOf(text: string): readonly ResponseAnnotation[] {
  return readAnnotations(text);
}

/**
 * Read the position an inline annotation reference names.
 *
 * The reference is the Markdown directive `:codex-annotation{index="N"}`.
 * Desktop accepts only a canonical positive integer literal; anything else
 * (`01`, `0`, `-1`, a word) leaves the reference without a position, and the
 * reply's renderer then draws nothing for it.
 * @param raw - the `index` attribute as the reply wrote it.
 * @returns the one-based attachment position, or undefined for any other value.
 */
export function responseAnnotationIndex(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const index = Number(raw);
  return Number.isSafeInteger(index) && index > 0 && String(index) === raw ? index : undefined;
}
