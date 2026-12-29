/**
 * Pure parsers, SVG sanitizer, and shared HTML/CSS shell primitives for public Artifact shares.
 * Zero external dependencies beyond Node's built-in `node:zlib` and `@codexhost/shared-contracts`.
 */
import { inflateRawSync } from "node:zlib";
import { ARTIFACT_SHARE_RENDERED_SVG_MAX_CHARS } from "@codexhost/shared-contracts";

export const MAX_INLINE_TABLE_ROWS = 3_000;
const MAX_INLINE_TABLE_COLS = 200;
const MAX_ZIP_ENTRIES = 256;
const MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 32 * 1024 * 1024;

export interface ParsedTableSheet {
  readonly name: string;
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly totalRows: number;
  readonly totalCols: number;
  readonly truncated: boolean;
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll("&", "\\u0026")
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029");
}

export function encodeRelativeHref(relPath: string): string {
  return `./${relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/")}`;
}

export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function baseFileName(relPath: string): string {
  const clean = relPath.trim().split(/[?#]/u, 1)[0] ?? "";
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return idx === -1 ? clean : clean.slice(idx + 1);
}

/* ==================== Shared Page Shell CSS ==================== */

export const BASE_SHELL_CSS = `
  :root {
    color-scheme: light dark;
    --bg: #f8f8f9;
    --surface: #ffffff;
    --surface-subtle: #f4f4f6;
    --surface-hover: #eceef1;
    --border: #e4e4e7;
    --border-strong: #d4d4d8;
    --text: #18181b;
    --text-muted: #71717a;
    --accent: #2563eb;
    --accent-soft: rgba(37, 99, 235, 0.12);
    --mark-bg: #fef08a;
    --mark-text: #18181b;
    --warn-bg: #fffbeb;
    --warn-border: #fde68a;
    --warn-text: #92400e;
    --canvas-bg: #ffffff;
    --canvas-grid: rgba(24, 24, 27, 0.055);
    --tok-key: #0f4c81;
    --tok-str: #15803d;
    --tok-num: #b45309;
    --tok-bool: #7c3aed;
    --tok-null: #71717a;
    --radius: 8px;
    --font-ui: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei UI", sans-serif;
    --font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: #0e0f12;
      --surface: #16171c;
      --surface-subtle: #1d1f26;
      --surface-hover: #252832;
      --border: #272933;
      --border-strong: #3a3d4a;
      --text: #f4f4f5;
      --text-muted: #a1a1aa;
      --accent: #60a5fa;
      --accent-soft: rgba(96, 165, 250, 0.16);
      --mark-bg: rgba(250, 204, 21, 0.32);
      --mark-text: #fef9c3;
      --warn-bg: rgba(245, 158, 11, 0.12);
      --warn-border: rgba(245, 158, 11, 0.32);
      --warn-text: #fcd34d;
      --canvas-bg: #ffffff;
      --canvas-grid: rgba(255, 255, 255, 0.05);
      --tok-key: #93c5fd;
      --tok-str: #86efac;
      --tok-num: #fdba74;
      --tok-bool: #c4b5fd;
      --tok-null: #a1a1aa;
    }
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; height: 100%; }
  body {
    display: flex;
    flex-direction: column;
    font: 14px/1.5 var(--font-ui);
    background: var(--bg);
    color: var(--text);
    -webkit-font-smoothing: antialiased;
  }
  .topbar {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    min-height: 52px;
    padding: 8px 16px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
  }
  .title-group {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex: 1 1 auto;
  }
  .title-group h1 {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
    letter-spacing: -0.01em;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .badge {
    flex: 0 0 auto;
    display: inline-flex;
    align-items: center;
    padding: 2px 7px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.02em;
    background: var(--surface-subtle);
    color: var(--text-muted);
    border: 1px solid var(--border);
    font-variant-numeric: tabular-nums;
  }
  .actions {
    flex: 0 0 auto;
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
    justify-content: flex-end;
  }
  .btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 30px;
    padding: 0 10px;
    border-radius: var(--radius);
    border: 1px solid var(--border-strong);
    background: var(--surface);
    color: var(--text);
    font: 500 12.5px/1 var(--font-ui);
    text-decoration: none;
    cursor: pointer;
    user-select: none;
    white-space: nowrap;
    transition: background-color 120ms ease, border-color 120ms ease;
  }
  .btn:hover { background: var(--surface-hover); }
  .btn:active { transform: translateY(0.5px); }
  .btn-icon { width: 30px; padding: 0; font-size: 15px; font-weight: 600; }
  .btn-primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #ffffff;
  }
  .btn-primary:hover { filter: brightness(1.06); background: var(--accent); }
  .zoom-label {
    min-width: 46px;
    text-align: center;
    font-size: 12px;
    font-weight: 500;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }
  .sep { width: 1px; height: 18px; background: var(--border); margin: 0 2px; }
  .banner {
    flex: 0 0 auto;
    padding: 8px 16px;
    font-size: 12.5px;
    background: var(--warn-bg);
    color: var(--warn-text);
    border-bottom: 1px solid var(--warn-border);
  }
  .search-input {
    height: 32px;
    width: 240px;
    max-width: 100%;
    padding: 0 10px;
    border-radius: var(--radius);
    border: 1px solid var(--border-strong);
    background: var(--surface);
    color: var(--text);
    font: 13px/1.4 var(--font-ui);
    outline: none;
  }
  .search-input:focus { border-color: var(--accent); box-shadow: 0 0 0 2px var(--accent-soft); }
  mark {
    background: var(--mark-bg);
    color: var(--mark-text);
    border-radius: 2px;
    padding: 0 1px;
  }
  @media (max-width: 640px) {
    .topbar { padding: 8px 12px; flex-wrap: wrap; }
    .search-input { width: 100%; font-size: 16px; }
  }
`;

/* ==================== SVG Validation & Sanitization ==================== */

const DANGEROUS_SVG_TAG_SET = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "foreignobject",
  "animate",
  "animatetransform",
  "animatemotion",
  "set",
  "handler",
  "listener",
]);

const SVG_URL_ATTR_LOCAL_NAMES = new Set([
  "href",
  "src",
  "action",
  "formaction",
  "from",
  "to",
  "values",
]);

const SVG_URL_NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  apos: "'",
  bsol: "\\",
  colon: ":",
  comma: ",",
  gt: ">",
  lt: "<",
  nbsp: " ",
  newline: "\n",
  num: "#",
  plus: "+",
  quot: '"',
  semi: ";",
  sol: "/",
  tab: "\t",
};

const MAX_SVG_SANITIZE_PASSES = 12;

function localXmlName(rawName: string): string {
  const lower = rawName.toLowerCase();
  const colon = lower.lastIndexOf(":");
  return colon === -1 ? lower : lower.slice(colon + 1);
}

function decodeHtmlEntitiesForUrlCheck(input: string): string {
  return input.replace(
    /&(?:#x([0-9a-f]+);?|#(\d+);?|([a-z][a-z0-9]+);?)/giu,
    (match, hex?: string, dec?: string, named?: string) => {
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
        return String.fromCodePoint(code);
      }
      if (dec !== undefined) {
        const code = Number.parseInt(dec, 10);
        if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return "";
        return String.fromCodePoint(code);
      }
      if (named !== undefined) {
        const mapped = SVG_URL_NAMED_ENTITIES[named.toLowerCase()];
        if (mapped !== undefined) return mapped;
      }
      return match;
    },
  );
}

function normalizeUrlForProtocolCheck(rawValue: string): string {
  return decodeHtmlEntitiesForUrlCheck(rawValue)
    .replace(/[\u0000-\u0020\u007f-\u009f]+/gu, "")
    .toLowerCase();
}

function isDangerousNormalizedUrl(normalized: string): boolean {
  return (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("data:text/html") ||
    normalized.startsWith("data:application/xhtml") ||
    normalized.startsWith("data:image/svg+xml")
  );
}

function isBlockedSvgAttribute(
  localTagName: string,
  rawAttrName: string,
  rawValue: string,
): boolean {
  const lowerName = rawAttrName.toLowerCase();
  const localAttrName = localXmlName(lowerName);

  if (lowerName.startsWith("on") || localAttrName.startsWith("on")) {
    return true;
  }

  if (localTagName === "use" && localAttrName === "href") {
    const normalized = normalizeUrlForProtocolCheck(rawValue);
    if (!normalized.startsWith("#") || normalized.length <= 1) {
      return true;
    }
    return false;
  }

  if (!SVG_URL_ATTR_LOCAL_NAMES.has(localAttrName)) {
    return false;
  }

  const decoded = decodeHtmlEntitiesForUrlCheck(rawValue);
  const fullNormalized = decoded.replace(/[\u0000-\u0020\u007f-\u009f]+/gu, "").toLowerCase();
  if (isDangerousNormalizedUrl(fullNormalized)) {
    return true;
  }

  if (localAttrName === "values") {
    for (const part of decoded.split(";")) {
      const normalizedPart = part.replace(/[\u0000-\u0020\u007f-\u009f]+/gu, "").toLowerCase();
      if (isDangerousNormalizedUrl(normalizedPart)) {
        return true;
      }
    }
  }

  return false;
}

interface ParsedOpeningTag {
  readonly rawTagName: string;
  readonly localTagName: string;
  readonly selfClosing: boolean;
  readonly sanitizedMarkup: string;
}

function parseAndSanitizeOpeningTag(tagMarkup: string): ParsedOpeningTag | null {
  const end = tagMarkup.length - 1;
  const nameMatch = /^<([A-Za-z][A-Za-z0-9_.:-]*)/u.exec(tagMarkup);
  if (!nameMatch) return null;

  const rawTagName = nameMatch[1]!;
  const localTagName = localXmlName(rawTagName);
  let pos = nameMatch[0].length;
  let selfClosing = false;
  const keptAttrs: string[] = [];

  while (pos < end) {
    while (pos < end && /\s/u.test(tagMarkup[pos]!)) pos += 1;
    if (pos >= end) break;

    if (tagMarkup[pos] === "/") {
      pos += 1;
      while (pos < end && /\s/u.test(tagMarkup[pos]!)) pos += 1;
      if (pos >= end) {
        selfClosing = true;
        break;
      }
      continue;
    }

    const nameStart = pos;
    while (pos < end && !/[\s=/>]/u.test(tagMarkup[pos]!)) pos += 1;
    const attrName = tagMarkup.slice(nameStart, pos);
    if (attrName.length === 0) {
      pos += 1;
      continue;
    }

    while (pos < end && /\s/u.test(tagMarkup[pos]!)) pos += 1;

    let hasValue = false;
    let quote: '"' | "'" | null = null;
    let rawValue = "";

    if (pos < end && tagMarkup[pos] === "=") {
      hasValue = true;
      pos += 1;
      while (pos < end && /\s/u.test(tagMarkup[pos]!)) pos += 1;

      if (pos < end && (tagMarkup[pos] === '"' || tagMarkup[pos] === "'")) {
        quote = tagMarkup[pos] as '"' | "'";
        pos += 1;
        const valStart = pos;
        const closeIdx = tagMarkup.indexOf(quote, pos);
        if (closeIdx === -1 || closeIdx >= end) return null;
        rawValue = tagMarkup.slice(valStart, closeIdx);
        pos = closeIdx + 1;
      } else {
        const valStart = pos;
        while (pos < end && !/\s/u.test(tagMarkup[pos]!)) pos += 1;
        rawValue = tagMarkup.slice(valStart, pos);
        if (pos === end && rawValue.endsWith("/")) {
          rawValue = rawValue.slice(0, -1);
          selfClosing = true;
        }
      }
    }

    if (isBlockedSvgAttribute(localTagName, attrName, rawValue)) {
      continue;
    }

    if (!hasValue) {
      keptAttrs.push(attrName);
    } else if (quote !== null) {
      keptAttrs.push(`${attrName}=${quote}${rawValue}${quote}`);
    } else {
      keptAttrs.push(`${attrName}="${rawValue.replaceAll('"', "&quot;")}"`);
    }
  }

  const attrsPart = keptAttrs.length > 0 ? ` ${keptAttrs.join(" ")}` : "";
  const sanitizedMarkup = `<${rawTagName}${attrsPart}${selfClosing ? "/>" : ">"}`;
  return { rawTagName, localTagName, selfClosing, sanitizedMarkup };
}

interface SanitizePassResult {
  readonly output: string;
  readonly hadMalformedLt: boolean;
}

function sanitizeSvgPass(input: string): SanitizePassResult | null {
  const len = input.length;
  const out: string[] = [];
  let i = 0;
  let skipTag: string | null = null;
  let skipDepth = 0;
  let hadMalformedLt = false;

  while (i < len) {
    const lt = input.indexOf("<", i);
    if (lt === -1) {
      if (skipTag === null) out.push(input.slice(i));
      break;
    }
    if (lt > i) {
      if (skipTag === null) out.push(input.slice(i, lt));
      i = lt;
    }

    if (skipTag === "script") {
      if (input.startsWith("</", i)) {
        const closeMatch = /^<\/\s*([A-Za-z][A-Za-z0-9_.:-]*)\s*>/u.exec(input.slice(i));
        if (closeMatch && localXmlName(closeMatch[1]!) === "script") {
          skipDepth -= 1;
          if (skipDepth === 0) skipTag = null;
          i += closeMatch[0].length;
          continue;
        }
      }
      i += 1;
      continue;
    }

    if (input.startsWith("<!--", i)) {
      const end = input.indexOf("-->", i + 4);
      if (end === -1) return null;
      i = end + 3;
      continue;
    }

    if (input.startsWith("<![CDATA[", i)) {
      const end = input.indexOf("]]>", i + 9);
      if (end === -1) return null;
      if (skipTag === null) out.push(input.slice(i, end + 3));
      i = end + 3;
      continue;
    }

    if (input.startsWith("<?", i)) {
      const end = input.indexOf("?>", i + 2);
      if (end === -1) return null;
      i = end + 2;
      continue;
    }

    if (input.startsWith("<!", i)) {
      let j = i + 2;
      let quote: '"' | "'" | null = null;
      let bracketDepth = 0;
      while (j < len) {
        const ch = input[j]!;
        if (quote !== null) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === "[") {
          bracketDepth += 1;
        } else if (ch === "]" && bracketDepth > 0) {
          bracketDepth -= 1;
        } else if (ch === ">" && bracketDepth === 0) {
          break;
        }
        j += 1;
      }
      if (j >= len) return null;
      i = j + 1;
      continue;
    }

    const nextChar = input[i + 1];
    if (nextChar === undefined || (nextChar !== "/" && !/[A-Za-z]/u.test(nextChar))) {
      if (skipTag === null) out.push("<");
      i += 1;
      continue;
    }

    let j = i + 1;
    let quote: '"' | "'" | null = null;
    let hitInnerLt = false;
    while (j < len) {
      const ch = input[j]!;
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "<") {
        hitInnerLt = true;
        break;
      } else if (ch === ">") {
        break;
      }
      j += 1;
    }

    if (hitInnerLt) {
      hadMalformedLt = true;
      if (skipTag === null) out.push(input.slice(i, j));
      i = j;
      continue;
    }

    if (j >= len || quote !== null) {
      return null;
    }

    const tagMarkup = input.slice(i, j + 1);
    i = j + 1;

    if (tagMarkup.startsWith("</")) {
      const closeMatch = /^<\/\s*([A-Za-z][A-Za-z0-9_.:-]*)\s*>$/u.exec(tagMarkup);
      if (!closeMatch) {
        if (skipTag === null) return null;
        continue;
      }
      const localName = localXmlName(closeMatch[1]!);
      if (skipTag !== null) {
        if (localName === skipTag) {
          skipDepth -= 1;
          if (skipDepth === 0) skipTag = null;
        }
        continue;
      }
      if (DANGEROUS_SVG_TAG_SET.has(localName)) {
        continue;
      }
      out.push(tagMarkup);
      continue;
    }

    const parsed = parseAndSanitizeOpeningTag(tagMarkup);
    if (!parsed) {
      if (skipTag === null) return null;
      continue;
    }

    if (skipTag !== null) {
      if (!parsed.selfClosing && parsed.localTagName === skipTag) {
        skipDepth += 1;
      }
      continue;
    }

    if (DANGEROUS_SVG_TAG_SET.has(parsed.localTagName)) {
      if (!parsed.selfClosing) {
        skipTag = parsed.localTagName;
        skipDepth = 1;
      }
      continue;
    }

    out.push(parsed.sanitizedMarkup);
  }

  if (skipTag !== null) {
    return null;
  }

  return { output: out.join(""), hadMalformedLt };
}

/**
 * Validate and sanitize a rendered SVG string before bundling into `diagram.svg`.
 * Returns cleaned SVG markup or `null` when input is empty, oversized, malformed,
 * or lacks an `<svg>` root.
 */
export function sanitizeRenderedSvg(rawSvg: string): string | null {
  if (typeof rawSvg !== "string") return null;
  if (rawSvg.length === 0 || rawSvg.length > ARTIFACT_SHARE_RENDERED_SVG_MAX_CHARS) return null;

  let text = rawSvg.replace(/^\uFEFF/u, "").trim();
  if (text.length === 0) return null;

  let converged = false;
  let finalHadMalformedLt = false;

  for (let pass = 0; pass < MAX_SVG_SANITIZE_PASSES; pass += 1) {
    const res = sanitizeSvgPass(text);
    if (!res) return null;
    const next = res.output.trim();
    if (next === text) {
      converged = true;
      finalHadMalformedLt = res.hadMalformedLt;
      break;
    }
    text = next;
  }

  if (!converged || finalHadMalformedLt) return null;
  if (!/^<svg(?:\s|>|\/)/iu.test(text) || !/<\/svg\s*>$/iu.test(text)) {
    return null;
  }
  if (text.length > ARTIFACT_SHARE_RENDERED_SVG_MAX_CHARS) return null;
  return text;
}

/* ==================== CSV / TSV Parser ==================== */

/** RFC-4180 delimited table parser (CSV / TSV) with BOM stripping and bounded inline rows. */
export function parseDelimitedTable(
  rawText: string,
  delimiter: "," | "\t",
  maxRows = MAX_INLINE_TABLE_ROWS,
): ParsedTableSheet {
  const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const parsedRows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  let totalDataRows = 0;
  let hasHeader = false;
  let truncated = false;
  let maxCols = 0;

  const commitRow = () => {
    row.push(field);
    field = "";
    const isSingleEmpty = row.length === 1 && row[0] === "";
    if (!hasHeader && isSingleEmpty) {
      row = [];
      return;
    }
    if (!hasHeader) {
      hasHeader = true;
      const capped = row.slice(0, MAX_INLINE_TABLE_COLS);
      maxCols = Math.max(maxCols, capped.length);
      parsedRows.push(capped);
      row = [];
      return;
    }
    if (isSingleEmpty) {
      row = [];
      return;
    }
    totalDataRows += 1;
    if (parsedRows.length - 1 < maxRows) {
      const capped = row.slice(0, MAX_INLINE_TABLE_COLS);
      maxCols = Math.max(maxCols, capped.length);
      parsedRows.push(capped);
    } else {
      truncated = true;
    }
    row = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = "";
      continue;
    }
    if (ch === "\r") {
      if (text[i + 1] === "\n") i += 1;
      commitRow();
      continue;
    }
    if (ch === "\n") {
      commitRow();
      continue;
    }
    field += ch;
  }

  if (field.length > 0 || row.length > 0) {
    commitRow();
  }

  if (parsedRows.length === 0) {
    return {
      name: "Sheet 1",
      headers: [],
      rows: [],
      totalRows: 0,
      totalCols: 0,
      truncated: false,
    };
  }

  const rawHeader = parsedRows[0]!;
  const headers: string[] = [];
  for (let c = 0; c < maxCols; c += 1) {
    const h = (rawHeader[c] ?? "").trim();
    headers.push(h.length > 0 ? h : `Col ${String(c + 1)}`);
  }

  const rows: string[][] = [];
  for (let r = 1; r < parsedRows.length; r += 1) {
    const cells = parsedRows[r]!;
    const padded: string[] = new Array<string>(maxCols);
    for (let c = 0; c < maxCols; c += 1) {
      padded[c] = cells[c] ?? "";
    }
    rows.push(padded);
  }

  return {
    name: "Sheet 1",
    headers,
    rows,
    totalRows: totalDataRows,
    totalCols: maxCols,
    truncated,
  };
}

/* ==================== XLSX (ZIP + OOXML) Pure-TS Parser ==================== */

function readZipEntries(archive: Buffer): Map<string, Buffer> {
  const minOffset = Math.max(0, archive.length - 65_557);
  let eocdOffset = -1;
  for (let i = archive.length - 22; i >= minOffset; i -= 1) {
    if (archive.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: missing EOCD signature.");
  }

  const entryCount = archive.readUInt16LE(eocdOffset + 10);
  const centralDirSize = archive.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = archive.readUInt32LE(eocdOffset + 16);

  if (entryCount > MAX_ZIP_ENTRIES || centralDirOffset + centralDirSize > archive.length) {
    throw new Error("ZIP archive central directory out of bounds or exceeds entry cap.");
  }

  const files = new Map<string, Buffer>();
  let pos = centralDirOffset;
  let totalUncompressed = 0;

  for (let idx = 0; idx < entryCount && pos + 46 <= centralDirOffset + centralDirSize; idx += 1) {
    if (archive.readUInt32LE(pos) !== 0x02014b50) break;
    const method = archive.readUInt16LE(pos + 10);
    const compressedSize = archive.readUInt32LE(pos + 20);
    const uncompressedSize = archive.readUInt32LE(pos + 24);
    const nameLen = archive.readUInt16LE(pos + 28);
    const extraLen = archive.readUInt16LE(pos + 30);
    const commentLen = archive.readUInt16LE(pos + 32);
    const localHeaderOffset = archive.readUInt32LE(pos + 42);
    const entryName = archive.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (entryName.endsWith("/")) continue;
    if (uncompressedSize > MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES) continue;
    if (localHeaderOffset + 30 > archive.length) continue;
    if (archive.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue;

    const localNameLen = archive.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = archive.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > archive.length) continue;

    const rawSlice = archive.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(rawSlice);
    } else if (method === 8) {
      data = inflateRawSync(rawSlice, { maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES });
    } else {
      continue;
    }

    totalUncompressed += data.byteLength;
    if (totalUncompressed > MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES) {
      throw new Error("ZIP archive exceeds maximum uncompressed size limit.");
    }
    files.set(entryName.replace(/^\/+/u, ""), data);
  }

  return files;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/giu, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/gu, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

function parseXmlAttrs(attrSource: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(attrSource)) !== null) {
    attrs[match[1]!] = decodeXmlEntities(match[2] ?? match[3] ?? "");
  }
  return attrs;
}

function extractXmlTextRuns(fragment: string): string {
  const parts: string[] = [];
  const re = /<(?:[a-zA-Z0-9_-]+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?t>/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(fragment)) !== null) {
    parts.push(decodeXmlEntities(match[1] ?? ""));
  }
  return parts.join("");
}

function parseSharedStrings(xml: string): string[] {
  const out: string[] = [];
  const siRe = /<(?:[a-zA-Z0-9_-]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?si>/gu;
  let match: RegExpExecArray | null;
  while ((match = siRe.exec(xml)) !== null) {
    out.push(extractXmlTextRuns(match[1] ?? ""));
  }
  return out;
}

function columnLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i += 1) {
    const code = letters.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      idx = idx * 26 + (code - 64);
    } else if (code >= 97 && code <= 122) {
      idx = idx * 26 + (code - 96);
    }
  }
  return Math.max(0, idx - 1);
}

function resolveWorkbookTargetPath(target: string): string {
  const clean = target.trim().replaceAll("\\", "/");
  if (clean.startsWith("/")) return clean.slice(1);
  if (clean.startsWith("xl/")) return clean;
  const segments = `xl/${clean}`.split("/");
  const resolved: string[] = [];
  for (const seg of segments) {
    if (!seg || seg === ".") continue;
    if (seg === "..") resolved.pop();
    else resolved.push(seg);
  }
  return resolved.join("/");
}

function parseWorksheetXml(
  sheetName: string,
  xml: string,
  sharedStrings: readonly string[],
  maxRows: number,
): ParsedTableSheet {
  const extractedRows: string[][] = [];
  let maxCols = 0;
  let totalDataRows = 0;
  let hasHeader = false;
  let truncated = false;

  const rowRe = /<(?:[a-zA-Z0-9_-]+:)?row\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?row>/gu;
  const cellRe = /<(?:[a-zA-Z0-9_-]+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?c>)/gu;

  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowRe.exec(xml)) !== null) {
    const rowBody = rowMatch[1] ?? "";
    const rowCells: string[] = [];
    let nextCol = 0;
    let nonEmpty = false;

    cellRe.lastIndex = 0;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellRe.exec(rowBody)) !== null) {
      const attrs = parseXmlAttrs(cellMatch[1] ?? "");
      const body = cellMatch[2] ?? "";
      let colIdx = nextCol;
      if (attrs.r) {
        const colMatch = /^([A-Za-z]+)/u.exec(attrs.r);
        if (colMatch?.[1]) colIdx = columnLettersToIndex(colMatch[1]);
      }
      nextCol = colIdx + 1;
      if (colIdx >= MAX_INLINE_TABLE_COLS) continue;

      const cellType = attrs.t ?? "";
      let value = "";
      if (cellType === "inlineStr") {
        value = extractXmlTextRuns(body);
      } else {
        const vMatch =
          /<(?:[a-zA-Z0-9_-]+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?v>/u.exec(body);
        const rawVal = vMatch ? decodeXmlEntities(vMatch[1] ?? "") : "";
        if (cellType === "s") {
          const idx = Number.parseInt(rawVal, 10);
          value = Number.isInteger(idx) && idx >= 0 ? (sharedStrings[idx] ?? "") : "";
        } else if (cellType === "b") {
          value = rawVal === "1" ? "TRUE" : rawVal === "0" ? "FALSE" : rawVal;
        } else {
          value = rawVal;
        }
      }

      if (value.length > 0) nonEmpty = true;
      while (rowCells.length <= colIdx) rowCells.push("");
      rowCells[colIdx] = value;
    }

    if (!nonEmpty) continue;

    if (!hasHeader) {
      hasHeader = true;
      maxCols = Math.max(maxCols, rowCells.length);
      extractedRows.push(rowCells);
      continue;
    }

    totalDataRows += 1;
    if (extractedRows.length - 1 < maxRows) {
      maxCols = Math.max(maxCols, rowCells.length);
      extractedRows.push(rowCells);
    } else {
      truncated = true;
    }
  }

  if (extractedRows.length === 0 || maxCols === 0) {
    return {
      name: sheetName,
      headers: [],
      rows: [],
      totalRows: 0,
      totalCols: 0,
      truncated: false,
    };
  }

  const rawHeader = extractedRows[0]!;
  const headers: string[] = [];
  for (let c = 0; c < maxCols; c += 1) {
    const label = (rawHeader[c] ?? "").trim();
    headers.push(label.length > 0 ? label : `Col ${String(c + 1)}`);
  }

  const rows: string[][] = [];
  for (let r = 1; r < extractedRows.length; r += 1) {
    const cells = extractedRows[r]!;
    const padded: string[] = new Array<string>(maxCols);
    for (let c = 0; c < maxCols; c += 1) {
      padded[c] = cells[c] ?? "";
    }
    rows.push(padded);
  }

  return {
    name: sheetName,
    headers,
    rows,
    totalRows: totalDataRows,
    totalCols: maxCols,
    truncated,
  };
}

/** Parse an `.xlsx` workbook buffer into tabular sheets using only Node's built-in `node:zlib`. */
export function parseXlsxWorkbook(
  archive: Buffer,
  maxRows = MAX_INLINE_TABLE_ROWS,
): ParsedTableSheet[] {
  const entries = readZipEntries(archive);
  const sharedStringsXml = entries.get("xl/sharedStrings.xml")?.toString("utf8");
  const sharedStrings = sharedStringsXml ? parseSharedStrings(sharedStringsXml) : [];

  const relsMap = new Map<string, string>();
  const relsXml = entries.get("xl/_rels/workbook.xml.rels")?.toString("utf8");
  if (relsXml) {
    const relRe = /<Relationship\b([^>]*)\/?>/giu;
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relRe.exec(relsXml)) !== null) {
      const attrs = parseXmlAttrs(relMatch[1] ?? "");
      if (attrs.Id && attrs.Target) {
        relsMap.set(attrs.Id, resolveWorkbookTargetPath(attrs.Target));
      }
    }
  }

  const sheetSpecs: Array<{ name: string; path: string }> = [];
  const workbookXml = entries.get("xl/workbook.xml")?.toString("utf8");
  if (workbookXml) {
    const sheetRe = /<(?:[a-zA-Z0-9_-]+:)?sheet\b([^>]*)\/?>/gu;
    let sheetMatch: RegExpExecArray | null;
    let fallbackIndex = 1;
    while ((sheetMatch = sheetRe.exec(workbookXml)) !== null) {
      const attrs = parseXmlAttrs(sheetMatch[1] ?? "");
      const name = attrs.name?.trim() || `Sheet ${String(fallbackIndex)}`;
      const rId = attrs["r:id"] ?? attrs.id;
      const resolvedPath =
        (rId ? relsMap.get(rId) : undefined) ?? `xl/worksheets/sheet${String(fallbackIndex)}.xml`;
      sheetSpecs.push({ name, path: resolvedPath });
      fallbackIndex += 1;
    }
  }

  if (sheetSpecs.length === 0) {
    const fallbackPaths = [...entries.keys()]
      .filter((p) => /^xl\/worksheets\/sheet\d+\.xml$/iu.test(p))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    fallbackPaths.forEach((p, idx) => {
      sheetSpecs.push({ name: `Sheet ${String(idx + 1)}`, path: p });
    });
  }

  const sheets: ParsedTableSheet[] = [];
  for (const spec of sheetSpecs) {
    const sheetXml = entries.get(spec.path)?.toString("utf8");
    if (!sheetXml) continue;
    sheets.push(parseWorksheetXml(spec.name, sheetXml, sharedStrings, maxRows));
  }
  return sheets;
}
