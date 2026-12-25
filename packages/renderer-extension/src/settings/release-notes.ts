const HEADING_PATTERN = /^(#{1,6})[ \t]+(.+?)\s*$/u;
const BLOCKQUOTE_PATTERN = /^>[ \t]?(.*?)\s*$/u;
const UNORDERED_ITEM_PATTERN = /^[-*][ \t]+(.+?)\s*$/u;
const CONTINUATION_PATTERN = /^[ \t]+(.+?)\s*$/u;
const ORDERED_ITEM_PATTERN = /^\d+[.)][ \t]+(.+?)\s*$/u;
const FENCE_PATTERN = /^```([\w+-]*)\s*$/u;
const DETAILS_OPEN_PATTERN = /^<details(\s+open)?\s*>$/iu;
const DETAILS_CLOSE_PATTERN = /^<\/details>\s*$/iu;
const SUMMARY_LINE_PATTERN = /^<summary>(.*?)<\/summary>\s*$/iu;
const THEMATIC_BREAK_PATTERN = /^(?:---|___|\*\*\*)[ \t]*$/u;
const BILINGUAL_SEPARATOR_PATTERN = /^---[ \t]*$/u;
const CJK_PATTERN = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;
const INLINE_PATTERN = /(`+)((?:(?!\1).)+)\1|\*\*(.+?)\*\*|\[([^\]]+)\]\(([^)\s]+)\)/gu;
const HTML_TAG_PATTERN = /<[^>]+>/gu;

function stripInlineMarkdown(text: string): string {
  return text
    .replace(INLINE_PATTERN, (_match, _ticks, code, bold, linkLabel) => {
      if (code !== undefined) return String(code);
      if (bold !== undefined) return String(bold);
      if (linkLabel !== undefined) return String(linkLabel);
      return "";
    })
    .replace(HTML_TAG_PATTERN, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/**
 * Split bilingual release notes (Chinese preamble + `---` + English preamble)
 * so the page shows the active UI language cleanly, falling back to full notes
 * whenever no bilingual split is detected.
 */
export function selectLocalizedReleaseNotes(markdown: string, locale: string): string {
  const normalized = markdown.replaceAll("\r\n", "\n").trim();
  if (!normalized) return "";
  const lines = normalized.split("\n");
  let inFence = false;
  let detailsDepth = 0;
  let separatorIndex = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index] ?? "";
    const trimmed = raw.trim();
    if (FENCE_PATTERN.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (DETAILS_OPEN_PATTERN.test(trimmed)) {
      detailsDepth += 1;
      continue;
    }
    if (DETAILS_CLOSE_PATTERN.test(trimmed)) {
      detailsDepth = Math.max(0, detailsDepth - 1);
      continue;
    }
    if (detailsDepth === 0 && BILINGUAL_SEPARATOR_PATTERN.test(raw)) {
      const left = lines.slice(0, index).join("\n").trim();
      const right = lines
        .slice(index + 1)
        .join("\n")
        .trim();
      if (left.length > 0 && right.length > 0) {
        const leftHasCjk = CJK_PATTERN.test(left);
        const rightLead = right.split("\n").find((line) => line.trim().length > 0) ?? "";
        const rightStartsCjk = CJK_PATTERN.test(rightLead);
        if (leftHasCjk !== rightStartsCjk) {
          separatorIndex = index;
          break;
        }
      }
    }
  }
  if (separatorIndex < 0) return normalized;
  const left = lines.slice(0, separatorIndex).join("\n").trim();
  const right = lines
    .slice(separatorIndex + 1)
    .join("\n")
    .trim();
  const leftIsZh = CJK_PATTERN.test(left);
  const preferZh = locale.toLowerCase().startsWith("zh");
  if (preferZh) return leftIsZh ? left : right;
  return leftIsZh ? right : left;
}

/** Extract a concise single-line summary from release notes for collapsed timeline items. */
export function extractReleaseNotesSummary(markdown: string, maxLength = 160): string | null {
  const normalized = markdown.replaceAll("\r\n", "\n").trim();
  if (!normalized) return null;
  const lines = normalized.split("\n");
  const paragraph: string[] = [];
  let inFence = false;
  let detailsDepth = 0;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (FENCE_PATTERN.test(raw)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (DETAILS_OPEN_PATTERN.test(trimmed)) {
      detailsDepth += 1;
      continue;
    }
    if (DETAILS_CLOSE_PATTERN.test(trimmed)) {
      detailsDepth = Math.max(0, detailsDepth - 1);
      continue;
    }
    if (detailsDepth > 0) continue;
    if (!trimmed) {
      if (paragraph.length > 0) break;
      continue;
    }
    if (
      HEADING_PATTERN.test(raw) ||
      THEMATIC_BREAK_PATTERN.test(raw) ||
      BLOCKQUOTE_PATTERN.test(raw) ||
      UNORDERED_ITEM_PATTERN.test(raw) ||
      ORDERED_ITEM_PATTERN.test(raw)
    ) {
      if (paragraph.length > 0) break;
      continue;
    }
    paragraph.push(trimmed);
  }
  if (paragraph.length === 0) {
    // Fall back to the first heading text if there is no lead paragraph.
    for (const raw of lines) {
      const heading = HEADING_PATTERN.exec(raw);
      if (heading?.[2]) {
        const cleaned = stripInlineMarkdown(heading[2]);
        if (cleaned)
          return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
      }
    }
    return null;
  }
  const cleaned = stripInlineMarkdown(paragraph.join(" "));
  if (!cleaned) return null;
  return cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
}

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

type ReleaseNotesDocument = Pick<Document, "createElement"> &
  Partial<Pick<Document, "createElementNS">>;

function createChevronDownIcon(document: ReleaseNotesDocument): Element | null {
  if (typeof document.createElementNS !== "function") return null;
  const svg = document.createElementNS(SVG_NAMESPACE, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "settings-update-notes-chevron");
  const path = document.createElementNS(SVG_NAMESPACE, "path");
  path.setAttribute("d", "m6 9 6 6 6-6");
  svg.append(path);
  return svg;
}

export function createReleaseNotesElement(
  document: ReleaseNotesDocument,
  markdown: string,
): HTMLElement {
  const root = document.createElement("div");
  root.className = "settings-update-notes";
  appendReleaseNotesBlocks(document, root, markdown);
  return root;
}

function appendReleaseNotesBlocks(
  document: ReleaseNotesDocument,
  root: HTMLElement,
  markdown: string,
): void {
  const lines = markdown.replaceAll("\r\n", "\n").split("\n");
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line.trim().length === 0) {
      index += 1;
      continue;
    }
    const fence = FENCE_PATTERN.exec(line);
    if (fence) {
      index = appendFencedCode(document, root, lines, index, fence[1] ?? "");
      continue;
    }
    const detailsOpen = DETAILS_OPEN_PATTERN.exec(line.trim());
    if (detailsOpen) {
      index = appendDetails(document, root, lines, index, Boolean(detailsOpen[1]));
      continue;
    }
    const heading = HEADING_PATTERN.exec(line);
    if (heading?.[1] && heading[2]) {
      const tag = `h${heading[1].length}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
      const element = document.createElement(tag);
      appendInline(document, element, heading[2]);
      root.append(element);
      index += 1;
      continue;
    }
    if (BLOCKQUOTE_PATTERN.test(line)) {
      index = appendBlockquote(document, root, lines, index);
      continue;
    }
    if (THEMATIC_BREAK_PATTERN.test(line)) {
      root.append(document.createElement("hr"));
      index += 1;
      continue;
    }
    if (UNORDERED_ITEM_PATTERN.test(line)) {
      index = appendList(document, root, lines, index, "ul", UNORDERED_ITEM_PATTERN);
      continue;
    }
    if (ORDERED_ITEM_PATTERN.test(line)) {
      index = appendList(document, root, lines, index, "ol", ORDERED_ITEM_PATTERN);
      continue;
    }
    index = appendParagraph(document, root, lines, index);
  }
}

function appendDetails(
  document: ReleaseNotesDocument,
  root: HTMLElement,
  lines: readonly string[],
  start: number,
  open: boolean,
): number {
  let depth = 1;
  let inFence = false;
  let index = start + 1;
  const innerLines: string[] = [];
  while (index < lines.length && depth > 0) {
    const current = lines[index] ?? "";
    if (FENCE_PATTERN.test(current)) {
      inFence = !inFence;
    } else if (!inFence) {
      const trimmed = current.trim();
      if (DETAILS_OPEN_PATTERN.test(trimmed)) depth += 1;
      else if (DETAILS_CLOSE_PATTERN.test(trimmed)) depth -= 1;
    }
    if (depth > 0) innerLines.push(current);
    index += 1;
  }

  let summaryText = "Details";
  const bodyLines: string[] = [];
  let foundSummary = false;
  for (const innerLine of innerLines) {
    if (!foundSummary && innerLine.trim().length === 0) continue;
    if (!foundSummary) {
      const summaryMatch = SUMMARY_LINE_PATTERN.exec(innerLine.trim());
      if (summaryMatch) {
        summaryText = summaryMatch[1]?.trim() || "Details";
        foundSummary = true;
        continue;
      }
      foundSummary = true;
    }
    bodyLines.push(innerLine);
  }

  const details = document.createElement("details");
  if (open) details.setAttribute("open", "");
  const summary = document.createElement("summary");
  const summaryLabel = document.createElement("span");
  summaryLabel.className = "settings-update-notes-summary-label";
  appendInline(document, summaryLabel, summaryText);
  summary.append(summaryLabel);
  const chevron = createChevronDownIcon(document);
  if (chevron) summary.append(chevron);
  details.append(summary);

  const body = document.createElement("div");
  body.className = "settings-update-notes-details-body";
  appendReleaseNotesBlocks(document, body, bodyLines.join("\n"));
  details.append(body);
  root.append(details);
  return index;
}

function appendFencedCode(
  document: ReleaseNotesDocument,
  root: HTMLElement,
  lines: readonly string[],
  start: number,
  language: string,
): number {
  const body: string[] = [];
  let index = start + 1;
  while (index < lines.length && !FENCE_PATTERN.test(lines[index] ?? "")) {
    body.push(lines[index] ?? "");
    index += 1;
  }
  if (index < lines.length) index += 1;
  const pre = document.createElement("pre");
  const code = document.createElement("code");
  if (language.length > 0) code.className = `language-${language}`;
  code.textContent = body.join("\n");
  pre.append(code);
  root.append(pre);
  return index;
}

function appendBlockquote(
  document: ReleaseNotesDocument,
  root: HTMLElement,
  lines: readonly string[],
  start: number,
): number {
  const blockquote = document.createElement("blockquote");
  const content: string[] = [];
  let index = start;
  while (index < lines.length) {
    const match = BLOCKQUOTE_PATTERN.exec(lines[index] ?? "");
    if (!match) break;
    content.push(match[1] ?? "");
    index += 1;
  }
  const paragraph = document.createElement("p");
  appendInline(document, paragraph, content.join(" ").trim());
  blockquote.append(paragraph);
  root.append(blockquote);
  return index;
}

function appendList(
  document: ReleaseNotesDocument,
  root: HTMLElement,
  lines: readonly string[],
  start: number,
  tag: "ul" | "ol",
  pattern: RegExp,
): number {
  const list = document.createElement(tag);
  let index = start;
  while (index < lines.length) {
    const item = pattern.exec(lines[index] ?? "");
    if (!item?.[1]) break;
    const entry = document.createElement("li");
    appendInline(document, entry, item[1]);
    index += 1;

    const continuationLines: string[] = [];
    while (index < lines.length) {
      const continuation = CONTINUATION_PATTERN.exec(lines[index] ?? "");
      if (!continuation?.[1]) break;
      continuationLines.push(continuation[1]);
      index += 1;
    }
    if (continuationLines.length > 0) {
      const continuation = document.createElement("span");
      continuation.className = "release-note-translation";
      appendInline(document, continuation, continuationLines.join(" "));
      entry.append(continuation);
    }
    list.append(entry);
  }
  root.append(list);
  return index;
}

function appendParagraph(
  document: ReleaseNotesDocument,
  root: HTMLElement,
  lines: readonly string[],
  start: number,
): number {
  const paragraphLines: string[] = [];
  let index = start;
  while (index < lines.length) {
    const current = lines[index] ?? "";
    if (
      current.trim().length === 0 ||
      FENCE_PATTERN.test(current) ||
      DETAILS_OPEN_PATTERN.test(current.trim()) ||
      DETAILS_CLOSE_PATTERN.test(current.trim()) ||
      HEADING_PATTERN.test(current) ||
      BLOCKQUOTE_PATTERN.test(current) ||
      THEMATIC_BREAK_PATTERN.test(current) ||
      UNORDERED_ITEM_PATTERN.test(current) ||
      ORDERED_ITEM_PATTERN.test(current)
    ) {
      break;
    }
    paragraphLines.push(current.trim());
    index += 1;
  }
  const paragraph = document.createElement("p");
  // Bilingual notes put the translation on the following line(s) of the same
  // paragraph; set it apart the same way list-item translations are.
  const primaryIsCjk = CJK_PATTERN.test(paragraphLines[0] ?? "");
  let previousWasTranslation = false;
  paragraphLines.forEach((line, lineIndex) => {
    if (lineIndex > 0 && !primaryIsCjk && CJK_PATTERN.test(line)) {
      const translation = document.createElement("span");
      translation.className = "release-note-translation";
      appendInline(document, translation, line);
      paragraph.append(translation);
      previousWasTranslation = true;
      return;
    }
    // A block-level translation already ends the line; a <br> would add a blank one.
    if (lineIndex > 0 && !previousWasTranslation) paragraph.append(document.createElement("br"));
    previousWasTranslation = false;
    appendInline(document, paragraph, line);
  });
  root.append(paragraph);
  return index;
}

function appendInline(document: ReleaseNotesDocument, parent: HTMLElement, text: string): void {
  let lastIndex = 0;
  for (const match of text.matchAll(INLINE_PATTERN)) {
    const index = match.index ?? 0;
    if (index > lastIndex) parent.append(text.slice(lastIndex, index));
    if (match[2] !== undefined) {
      const code = document.createElement("code");
      code.textContent = match[2];
      parent.append(code);
    } else if (match[3] !== undefined) {
      const strong = document.createElement("strong");
      strong.textContent = match[3];
      parent.append(strong);
    } else {
      const href = match[5] ?? "";
      if (!isSafeLink(href)) {
        parent.append(match[4] ?? "");
      } else {
        const link = document.createElement("a");
        link.textContent = match[4] ?? "";
        link.setAttribute("href", href);
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener noreferrer");
        parent.append(link);
      }
    }
    lastIndex = index + match[0].length;
  }
  if (lastIndex < text.length) parent.append(text.slice(lastIndex));
}

function isSafeLink(href: string): boolean {
  try {
    const url = new URL(href, "https://codexhost.invalid");
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}
