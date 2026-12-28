/** Pure-TypeScript offline OOXML parser for `.docx` and `.pptx` archives with zip-bomb and URL guards. */
import { strFromU8, unzipSync } from "fflate";

/** Total uncompressed archive ceiling (30 MiB) to guard against zip bombs. */
export const MAX_OOXML_UNZIP_BYTES = 30 * 1024 * 1024;

/** Single archive entry uncompressed ceiling (20 MiB). */
export const MAX_OOXML_ENTRY_BYTES = 20 * 1024 * 1024;

/** Maximum entry count allowed inside an OOXML ZIP archive. */
export const MAX_OOXML_ENTRIES = 2000;

export interface ParseOoxmlOptions {
  readonly maxUnzipBytes?: number | undefined;
  readonly maxEntryBytes?: number | undefined;
  readonly maxEntries?: number | undefined;
}

export interface OfficeMediaAsset {
  readonly id: string;
  readonly path: string;
  readonly mediaType: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly alt?: string | undefined;
}

export interface DocxTextRun {
  readonly kind: "text";
  readonly text: string;
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly underline?: boolean | undefined;
  readonly strike?: boolean | undefined;
  readonly code?: boolean | undefined;
  readonly href?: string | undefined;
}

export interface DocxImageRun {
  readonly kind: "image";
  readonly mediaId: string;
  readonly alt?: string | undefined;
}

export interface DocxBreakRun {
  readonly kind: "break";
}

export type DocxInline = DocxTextRun | DocxImageRun | DocxBreakRun;

export interface DocxHeadingItem {
  readonly id: string;
  readonly level: 1 | 2 | 3 | 4 | 5 | 6;
  readonly text: string;
}

export interface DocxTableCell {
  readonly paragraphs: readonly DocxCellParagraph[];
  readonly colSpan: number;
  readonly isHeader?: boolean | undefined;
}

export interface DocxCellParagraph {
  readonly runs: readonly DocxInline[];
  readonly text: string;
}

export interface DocxTableRow {
  readonly cells: readonly DocxTableCell[];
  readonly isHeader?: boolean | undefined;
}

export type DocxBlock =
  | {
      readonly kind: "heading";
      readonly id: string;
      readonly level: 1 | 2 | 3 | 4 | 5 | 6;
      readonly runs: readonly DocxInline[];
      readonly text: string;
    }
  | {
      readonly kind: "paragraph";
      readonly runs: readonly DocxInline[];
      readonly text: string;
      readonly align?: "left" | "center" | "right" | "justify" | undefined;
    }
  | {
      readonly kind: "list_item";
      readonly ordered: boolean;
      readonly level: number;
      readonly runs: readonly DocxInline[];
      readonly text: string;
    }
  | {
      readonly kind: "table";
      readonly rows: readonly DocxTableRow[];
    }
  | {
      readonly kind: "page_break";
    }
  | {
      readonly kind: "image";
      readonly mediaId: string;
      readonly alt?: string | undefined;
    };

export interface ParsedDocxDocument {
  readonly format: "docx";
  readonly title: string | null;
  readonly blocks: readonly DocxBlock[];
  readonly headings: readonly DocxHeadingItem[];
  readonly media: Readonly<Record<string, OfficeMediaAsset>>;
  readonly plainText: string;
}

export interface PptxBoxPercent {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export interface PptxTextParagraph {
  readonly runs: readonly DocxTextRun[];
  readonly text: string;
  readonly level: number;
  readonly bullet?: "unordered" | "ordered" | undefined;
  readonly align?: "left" | "center" | "right" | "justify" | undefined;
}

export type PptxSlideElement =
  | {
      readonly kind: "text";
      readonly role: "title" | "subtitle" | "body" | "caption";
      readonly paragraphs: readonly PptxTextParagraph[];
      readonly box?: PptxBoxPercent | undefined;
    }
  | {
      readonly kind: "table";
      readonly rows: readonly DocxTableRow[];
      readonly box?: PptxBoxPercent | undefined;
    }
  | {
      readonly kind: "image";
      readonly mediaId: string;
      readonly alt?: string | undefined;
      readonly box?: PptxBoxPercent | undefined;
    };

export interface ParsedPptxSlide {
  readonly index: number;
  readonly title: string;
  readonly elements: readonly PptxSlideElement[];
  readonly notes: string;
  readonly plainText: string;
}

export interface ParsedPptxDeck {
  readonly format: "pptx";
  readonly title: string | null;
  readonly slideWidthEmu: number;
  readonly slideHeightEmu: number;
  readonly aspectRatio: number;
  readonly slides: readonly ParsedPptxSlide[];
  readonly media: Readonly<Record<string, OfficeMediaAsset>>;
}

export class OoxmlParseError extends Error {
  constructor(
    message: string,
    readonly code: "invalid_zip" | "size_limit" | "missing_part" | "invalid_xml",
  ) {
    super(message);
    this.name = "OoxmlParseError";
  }
}

/* ==================== Lightweight Dual-Environment XML Tree Parser ==================== */

interface XmlElementNode {
  readonly type: "element";
  readonly tag: string;
  readonly local: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: XmlNode[];
}

interface XmlTextNode {
  readonly type: "text";
  readonly value: string;
}

type XmlNode = XmlElementNode | XmlTextNode;

const NAMED_XML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00A0",
};

function decodeXmlEntities(raw: string): string {
  if (!raw.includes("&")) return raw;
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/gu, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : full;
    }
    return NAMED_XML_ENTITIES[entity] ?? full;
  });
}

function stripNamespace(name: string): string {
  const colon = name.indexOf(":");
  return colon >= 0 ? name.slice(colon + 1) : name;
}

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  for (const match of raw.matchAll(attrRe)) {
    const key = match[1]!;
    const value = decodeXmlEntities(match[2] ?? match[3] ?? "");
    attrs[key] = value;
  }
  return attrs;
}

/**
 * Pure-TypeScript XML parser safe for both Node/Vitest and browser runtimes.
 * Ignores DOCTYPE/ENTITY declarations (preventing XXE) and preserves significant whitespace.
 */
function parseXml(xml: string): XmlElementNode | null {
  const root: XmlElementNode = {
    type: "element",
    tag: "#root",
    local: "#root",
    attrs: {},
    children: [],
  };
  const stack: XmlElementNode[] = [root];
  const len = xml.length;
  let i = 0;

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) {
      if (i < len)
        stack.at(-1)!.children.push({ type: "text", value: decodeXmlEntities(xml.slice(i)) });
      break;
    }
    if (lt > i)
      stack.at(-1)!.children.push({ type: "text", value: decodeXmlEntities(xml.slice(i, lt)) });

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      stack.at(-1)!.children.push({
        type: "text",
        value: end === -1 ? xml.slice(lt + 9) : xml.slice(lt + 9, end),
      });
      i = end === -1 ? len : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      let depth = 1;
      let cursor = lt + 2;
      let quote: string | null = null;
      while (cursor < len && depth > 0) {
        const ch = xml[cursor]!;
        if (quote !== null) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === "<") depth += 1;
        else if (ch === ">") depth -= 1;
        cursor += 1;
      }
      i = cursor;
      continue;
    }

    let gt = lt + 1;
    let quote: string | null = null;
    while (gt < len) {
      const ch = xml[gt]!;
      if (quote !== null) {
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") break;
      gt += 1;
    }
    if (gt >= len) break;

    const inner = xml.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (inner.length === 0) continue;

    if (inner.startsWith("/")) {
      const closeTag = inner.slice(1).trim();
      const closeLocal = stripNamespace(closeTag);
      for (let idx = stack.length - 1; idx >= 1; idx -= 1) {
        if (stack[idx]!.tag === closeTag || stack[idx]!.local === closeLocal) {
          stack.length = idx;
          break;
        }
      }
      continue;
    }

    const selfClosing = inner.endsWith("/");
    const header = selfClosing ? inner.slice(0, -1).trim() : inner;
    const spaceMatch = /\s/u.exec(header);
    const tag = spaceMatch === null ? header : header.slice(0, spaceMatch.index);
    const attrPart = spaceMatch === null ? "" : header.slice(spaceMatch.index + 1);
    const element: XmlElementNode = {
      type: "element",
      tag,
      local: stripNamespace(tag),
      attrs: attrPart.length > 0 ? parseAttributes(attrPart) : {},
      children: [],
    };
    stack.at(-1)!.children.push(element);
    if (!selfClosing) stack.push(element);
  }

  return root.children.find((child): child is XmlElementNode => child.type === "element") ?? null;
}

function childElements(node: XmlElementNode, localName?: string): XmlElementNode[] {
  const out: XmlElementNode[] = [];
  for (const child of node.children) {
    if (child.type !== "element") continue;
    if (localName === undefined || child.local === localName) out.push(child);
  }
  return out;
}

function firstChild(node: XmlElementNode, localName: string): XmlElementNode | undefined {
  for (const child of node.children) {
    if (child.type === "element" && child.local === localName) return child;
  }
  return undefined;
}

function findDescendants(node: XmlElementNode, localName: string): XmlElementNode[] {
  const out: XmlElementNode[] = [];
  const visit = (cur: XmlElementNode): void => {
    for (const child of cur.children) {
      if (child.type !== "element") continue;
      if (child.local === localName) out.push(child);
      visit(child);
    }
  };
  visit(node);
  return out;
}

function getAttr(node: XmlElementNode, name: string): string | undefined {
  if (Object.hasOwn(node.attrs, name)) return node.attrs[name];
  for (const [key, value] of Object.entries(node.attrs)) {
    if (stripNamespace(key) === name) return value;
  }
  return undefined;
}

/** Prefer namespace-qualified relationship attributes (e.g. `r:id`, `r:embed`) over bare attributes like `id="256"`. */
function getRelAttr(node: XmlElementNode, localName: string): string | undefined {
  const directRel = `r:${localName}`;
  if (Object.hasOwn(node.attrs, directRel)) return node.attrs[directRel];
  for (const [key, value] of Object.entries(node.attrs)) {
    if (key.includes(":") && stripNamespace(key) === localName) return value;
  }
  return node.attrs[localName];
}

function collectNodeText(node: XmlElementNode): string {
  let out = "";
  for (const child of node.children) {
    if (child.type === "text") out += child.value;
    else out += collectNodeText(child);
  }
  return out;
}

/* ==================== Safe ZIP Unpacking, Paths & Media ==================== */

function safeUnzipOoxml(
  bytes: Uint8Array,
  options: ParseOoxmlOptions = {},
): Record<string, Uint8Array> {
  const maxUnzipBytes = Math.max(1024, Math.floor(options.maxUnzipBytes ?? MAX_OOXML_UNZIP_BYTES));
  const maxEntryBytes = Math.max(1024, Math.floor(options.maxEntryBytes ?? MAX_OOXML_ENTRY_BYTES));
  const maxEntries = Math.max(1, Math.floor(options.maxEntries ?? MAX_OOXML_ENTRIES));

  if (bytes.byteLength < 4 || bytes[0] !== 0x50 || bytes[1] !== 0x4b) {
    throw new OoxmlParseError("Invalid Office archive: missing ZIP signature.", "invalid_zip");
  }

  let declaredTotal = 0;
  let entryCount = 0;
  let limitError: OoxmlParseError | null = null;
  let files: Record<string, Uint8Array>;

  const checkEntryBudget = (name: string, size: number, total: number): OoxmlParseError | null => {
    if (size > maxEntryBytes) {
      return new OoxmlParseError(
        `Archive entry "${name}" exceeds safe uncompressed size limit.`,
        "size_limit",
      );
    }
    if (total > maxUnzipBytes) {
      return new OoxmlParseError(
        `Archive exceeds safe total uncompressed size limit (${String(maxUnzipBytes)} bytes).`,
        "size_limit",
      );
    }
    return null;
  };

  try {
    files = unzipSync(bytes, {
      filter(info) {
        entryCount += 1;
        if (entryCount > maxEntries) {
          limitError = new OoxmlParseError(
            `Archive exceeds maximum entry count (${String(maxEntries)}).`,
            "size_limit",
          );
          return false;
        }
        declaredTotal += info.originalSize;
        limitError = checkEntryBudget(info.name, info.originalSize, declaredTotal);
        return limitError === null;
      },
    });
  } catch (error) {
    if (error instanceof OoxmlParseError) throw error;
    throw new OoxmlParseError(
      `Failed to decompress Office archive: ${error instanceof Error ? error.message : String(error)}`,
      "invalid_zip",
    );
  }

  if (limitError !== null) throw limitError;

  // Re-verify actual decompressed bytes to protect against forged central directory sizes.
  let actualTotal = 0;
  const normalized: Record<string, Uint8Array> = {};
  for (const [rawName, entryBytes] of Object.entries(files)) {
    actualTotal += entryBytes.byteLength;
    const budgetErr = checkEntryBudget(rawName, entryBytes.byteLength, actualTotal);
    if (budgetErr !== null) throw budgetErr;
    normalized[rawName.replaceAll("\\", "/").replace(/^\/+/u, "")] = entryBytes;
  }
  return normalized;
}

function readZipXml(
  files: Readonly<Record<string, Uint8Array>>,
  path: string,
): XmlElementNode | null {
  const entry = files[path];
  if (entry === undefined) return null;
  const text = strFromU8(entry);
  return parseXml(text);
}

function resolveZipRelativePath(baseDir: string, target: string): string | null {
  const cleaned = target.trim().replaceAll("\\", "/");
  if (cleaned.length === 0) return null;
  const baseSegments = cleaned.startsWith("/")
    ? []
    : baseDir
        .replaceAll("\\", "/")
        .split("/")
        .filter((seg) => seg.length > 0);
  const targetSegments = cleaned.split("/").filter((seg) => seg.length > 0 && seg !== ".");
  const resolved = [...baseSegments];
  for (const segment of targetSegments) {
    if (segment === "..") {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      resolved.push(segment);
    }
  }
  return resolved.join("/");
}

interface OoxmlRelationship {
  readonly id: string;
  readonly target: string;
  readonly targetMode: string;
  readonly type: string;
}

function parseRelationships(
  files: Readonly<Record<string, Uint8Array>>,
  relsPath: string,
): Map<string, OoxmlRelationship> {
  const map = new Map<string, OoxmlRelationship>();
  const doc = readZipXml(files, relsPath);
  if (doc === null) return map;
  for (const rel of childElements(doc, "Relationship")) {
    const id = getAttr(rel, "Id");
    const target = getAttr(rel, "Target");
    if (!id || !target) continue;
    map.set(id, {
      id,
      target,
      targetMode: (getAttr(rel, "TargetMode") ?? "").toLowerCase(),
      type: getAttr(rel, "Type") ?? "",
    });
  }
  return map;
}

function sanitizeSafeUrl(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol === "https:" ||
      parsed.protocol === "http:" ||
      parsed.protocol === "mailto:"
    ) {
      return parsed.href;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

const MEDIA_MIME_BY_EXT: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
};

const ALIGNMENT_MAP: Readonly<Record<string, "left" | "center" | "right" | "justify">> = {
  center: "center",
  ctr: "center",
  right: "right",
  r: "right",
  both: "justify",
  justify: "justify",
  just: "justify",
  left: "left",
  l: "left",
};

function mediaTypeForPath(path: string): string | null {
  const dot = path.lastIndexOf(".");
  if (dot < 0) return null;
  return MEDIA_MIME_BY_EXT[path.slice(dot).toLowerCase()] ?? null;
}

function copyToArrayBufferBytes(input: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(new ArrayBuffer(input.byteLength));
  copy.set(input);
  return copy;
}

function isXmlToggleOn(el: XmlElementNode | undefined): boolean {
  if (el === undefined) return false;
  const val = getAttr(el, "val");
  if (val === undefined) return true;
  const lower = val.trim().toLowerCase();
  return lower !== "0" && lower !== "false" && lower !== "off" && lower !== "none";
}

function isMonospaceFont(name: string): boolean {
  return /\b(?:mono|consolas|courier|menlo|fira\s*code|jetbrains|source\s*code|cascadia|inconsolata|code|verbatim)\b/iu.test(
    name,
  );
}

function mapAlignment(
  raw: string | undefined,
): "left" | "center" | "right" | "justify" | undefined {
  return raw ? ALIGNMENT_MAP[raw.toLowerCase()] : undefined;
}

function slugifyHeading(text: string, used: Map<string, number>): string {
  const base =
    text
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/gu, "")
      .slice(0, 64) || "section";
  const count = used.get(base) ?? 0;
  used.set(base, count + 1);
  return count === 0 ? base : `${base}-${String(count + 1)}`;
}

/* ==================== DOCX Parser ==================== */

interface DocxStyleInfo {
  readonly name: string;
  readonly outlineLevel?: number | undefined;
  readonly isCode?: boolean | undefined;
}

function parseDocxStyles(files: Readonly<Record<string, Uint8Array>>): Map<string, DocxStyleInfo> {
  const styles = new Map<string, DocxStyleInfo>();
  const doc = readZipXml(files, "word/styles.xml");
  if (doc === null) return styles;
  for (const styleEl of childElements(doc, "style")) {
    const id = getAttr(styleEl, "styleId");
    if (!id) continue;
    const nameEl = firstChild(styleEl, "name");
    const name = getAttr(nameEl ?? styleEl, "val") ?? id;
    const pPr = firstChild(styleEl, "pPr");
    const outlineEl = pPr ? firstChild(pPr, "outlineLvl") : undefined;
    const outlineRaw = outlineEl ? getAttr(outlineEl, "val") : undefined;
    const outlineLevel =
      outlineRaw !== undefined && /^\d+$/u.test(outlineRaw)
        ? Number.parseInt(outlineRaw, 10)
        : undefined;
    const rPr = firstChild(styleEl, "rPr");
    const rFonts = rPr ? firstChild(rPr, "rFonts") : undefined;
    const fontName =
      (rFonts ? (getAttr(rFonts, "ascii") ?? getAttr(rFonts, "hAnsi") ?? "") : "") || "";
    const isCode = isMonospaceFont(id) || isMonospaceFont(name) || isMonospaceFont(fontName);
    styles.set(id, { name, outlineLevel, isCode });
  }
  return styles;
}

function parseDocxNumbering(files: Readonly<Record<string, Uint8Array>>): Map<string, boolean> {
  const orderedByNumId = new Map<string, boolean>();
  const doc = readZipXml(files, "word/numbering.xml");
  if (doc === null) return orderedByNumId;

  const abstractOrdered = new Map<string, boolean>();
  for (const abs of childElements(doc, "abstractNum")) {
    const absId = getAttr(abs, "abstractNumId");
    if (!absId) continue;
    const lvl0 =
      childElements(abs, "lvl").find((l) => getAttr(l, "ilvl") === "0") ?? firstChild(abs, "lvl");
    const fmtEl = lvl0 ? firstChild(lvl0, "numFmt") : undefined;
    const fmt = (fmtEl ? getAttr(fmtEl, "val") : undefined)?.toLowerCase() ?? "";
    const ordered = fmt.length > 0 && fmt !== "bullet" && fmt !== "none";
    abstractOrdered.set(absId, ordered);
  }

  for (const num of childElements(doc, "num")) {
    const numId = getAttr(num, "numId");
    const absRef = firstChild(num, "abstractNumId");
    const absId = absRef ? getAttr(absRef, "val") : undefined;
    if (numId && absId) {
      orderedByNumId.set(numId, abstractOrdered.get(absId) ?? false);
    }
  }
  return orderedByNumId;
}

function detectDocxHeadingLevel(
  pPr: XmlElementNode | undefined,
  styles: ReadonlyMap<string, DocxStyleInfo>,
): 1 | 2 | 3 | 4 | 5 | 6 | null {
  if (pPr === undefined) return null;

  const pStyle = firstChild(pPr, "pStyle");
  const styleId = pStyle ? getAttr(pStyle, "val") : undefined;
  const info = styleId ? styles.get(styleId) : undefined;

  const candidates = [styleId ?? "", info?.name ?? ""];
  for (const raw of candidates) {
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const lower = trimmed.toLowerCase();
    if (lower === "title" || trimmed === "标题") return 1;
    if (lower === "subtitle" || trimmed === "副标题") return 2;
    const headingMatch = /^(?:heading|标题|h)\s*([1-6])$/iu.exec(trimmed);
    if (headingMatch !== null) {
      return Number.parseInt(headingMatch[1]!, 10) as 1 | 2 | 3 | 4 | 5 | 6;
    }
  }

  const outlineEl = firstChild(pPr, "outlineLvl");
  const directOutline = outlineEl ? getAttr(outlineEl, "val") : undefined;
  const lvl =
    directOutline !== undefined && /^\d+$/u.test(directOutline)
      ? Number.parseInt(directOutline, 10)
      : info?.outlineLevel;
  if (lvl !== undefined && lvl >= 0 && lvl <= 5) {
    return (lvl + 1) as 1 | 2 | 3 | 4 | 5 | 6;
  }
  return null;
}

interface MediaCollector {
  readonly register: (
    files: Readonly<Record<string, Uint8Array>>,
    archivePath: string,
    alt?: string,
  ) => string | null;
  readonly assets: Record<string, OfficeMediaAsset>;
}

function createMediaCollector(): MediaCollector {
  const byPath = new Map<string, string>();
  const assets: Record<string, OfficeMediaAsset> = {};
  let seq = 0;

  return {
    assets,
    register(files, archivePath, alt) {
      const existing = byPath.get(archivePath);
      if (existing !== undefined) return existing;
      const rawBytes = files[archivePath];
      if (rawBytes === undefined) return null;
      const mediaType = mediaTypeForPath(archivePath);
      if (mediaType === null) return null;
      seq += 1;
      const id = `media-${String(seq)}`;
      byPath.set(archivePath, id);
      assets[id] = {
        id,
        path: archivePath,
        mediaType,
        bytes: copyToArrayBufferBytes(rawBytes),
        ...(alt ? { alt } : {}),
      };
      return id;
    },
  };
}

function resolveRelMediaId(
  relId: string | undefined,
  baseDir: string,
  files: Readonly<Record<string, Uint8Array>>,
  rels: ReadonlyMap<string, OoxmlRelationship>,
  media: MediaCollector,
  alt?: string,
): string | null {
  if (!relId) return null;
  const rel = rels.get(relId);
  if (!rel || rel.targetMode === "external") return null;
  const resolved = resolveZipRelativePath(baseDir, rel.target);
  return resolved ? media.register(files, resolved, alt) : null;
}

function extractInlineText(inlines: readonly DocxInline[]): string {
  let out = "";
  for (const item of inlines) {
    if (item.kind === "text") out += item.text;
    else if (item.kind === "break") out += "\n";
  }
  return out;
}

function parseDocxRun(
  runEl: XmlElementNode,
  files: Readonly<Record<string, Uint8Array>>,
  rels: ReadonlyMap<string, OoxmlRelationship>,
  styles: ReadonlyMap<string, DocxStyleInfo>,
  media: MediaCollector,
  href: string | undefined,
  paragraphIsCode: boolean,
): { readonly inlines: DocxInline[]; readonly hasPageBreak: boolean } {
  const rPr = firstChild(runEl, "rPr");
  const rStyleEl = rPr ? firstChild(rPr, "rStyle") : undefined;
  const rStyleVal = rStyleEl ? (getAttr(rStyleEl, "val") ?? "") : "";
  const rFonts = rPr ? firstChild(rPr, "rFonts") : undefined;
  const fontHint = rFonts
    ? `${getAttr(rFonts, "ascii") ?? ""} ${getAttr(rFonts, "hAnsi") ?? ""} ${getAttr(rFonts, "cs") ?? ""}`
    : "";

  const bold = rPr ? isXmlToggleOn(firstChild(rPr, "b")) : false;
  const italic = rPr ? isXmlToggleOn(firstChild(rPr, "i")) : false;
  const underlineEl = rPr ? firstChild(rPr, "u") : undefined;
  const underline =
    underlineEl !== undefined && (getAttr(underlineEl, "val") ?? "single").toLowerCase() !== "none";
  const strike = rPr
    ? isXmlToggleOn(firstChild(rPr, "strike")) || isXmlToggleOn(firstChild(rPr, "dstrike"))
    : false;
  const code =
    paragraphIsCode ||
    styles.get(rStyleVal)?.isCode === true ||
    isMonospaceFont(rStyleVal) ||
    isMonospaceFont(fontHint);

  const inlines: DocxInline[] = [];
  let hasPageBreak = false;

  const pushText = (text: string): void => {
    if (text.length === 0) return;
    inlines.push({
      kind: "text",
      text,
      ...(bold ? { bold: true } : {}),
      ...(italic ? { italic: true } : {}),
      ...(underline ? { underline: true } : {}),
      ...(strike ? { strike: true } : {}),
      ...(code ? { code: true } : {}),
      ...(href ? { href } : {}),
    });
  };

  for (const child of runEl.children) {
    if (child.type !== "element") continue;
    switch (child.local) {
      case "t":
      case "delText":
        pushText(collectNodeText(child));
        break;
      case "tab":
        pushText("\t");
        break;
      case "cr":
        inlines.push({ kind: "break" });
        break;
      case "br": {
        const brType = (getAttr(child, "type") ?? "").toLowerCase();
        if (brType === "page") {
          hasPageBreak = true;
        } else {
          inlines.push({ kind: "break" });
        }
        break;
      }
      case "drawing":
      case "pict": {
        const blips = findDescendants(child, "blip");
        const docPr = findDescendants(child, "docPr")[0];
        const alt =
          (docPr ? (getAttr(docPr, "descr") ?? getAttr(docPr, "name")) : undefined)?.trim() ||
          undefined;
        const targets = blips.length > 0 ? blips : findDescendants(child, "imagedata");
        for (const node of targets) {
          const relId =
            blips.length > 0
              ? (getRelAttr(node, "embed") ?? getRelAttr(node, "link"))
              : getRelAttr(node, "id");
          const mediaId = resolveRelMediaId(relId, "word", files, rels, media, alt);
          if (mediaId !== null) inlines.push({ kind: "image", mediaId, ...(alt ? { alt } : {}) });
        }
        break;
      }
      default:
        break;
    }
  }

  return { inlines, hasPageBreak };
}

function parseDocxParagraphInlines(
  pEl: XmlElementNode,
  files: Readonly<Record<string, Uint8Array>>,
  rels: ReadonlyMap<string, OoxmlRelationship>,
  styles: ReadonlyMap<string, DocxStyleInfo>,
  media: MediaCollector,
  paragraphIsCode: boolean,
): { readonly inlines: DocxInline[]; readonly hasPageBreak: boolean } {
  const inlines: DocxInline[] = [];
  let hasPageBreak = false;

  const visitChildren = (parent: XmlElementNode, href: string | undefined): void => {
    for (const child of parent.children) {
      if (child.type !== "element") continue;
      if (child.local === "r") {
        const parsed = parseDocxRun(child, files, rels, styles, media, href, paragraphIsCode);
        inlines.push(...parsed.inlines);
        if (parsed.hasPageBreak) hasPageBreak = true;
      } else if (child.local === "hyperlink") {
        const relId = getRelAttr(child, "id");
        const rel = relId ? rels.get(relId) : undefined;
        const safeHref = rel ? sanitizeSafeUrl(rel.target) : undefined;
        visitChildren(child, safeHref ?? href);
      } else if (
        child.local === "smartTag" ||
        child.local === "sdt" ||
        child.local === "sdtContent" ||
        child.local === "ins"
      ) {
        visitChildren(child, href);
      }
    }
  };

  visitChildren(pEl, undefined);
  return { inlines, hasPageBreak };
}

function parseDocxTable(
  tblEl: XmlElementNode,
  files: Readonly<Record<string, Uint8Array>>,
  rels: ReadonlyMap<string, OoxmlRelationship>,
  styles: ReadonlyMap<string, DocxStyleInfo>,
  media: MediaCollector,
): DocxTableRow[] {
  const rows: DocxTableRow[] = [];
  for (const trEl of childElements(tblEl, "tr")) {
    const trPr = firstChild(trEl, "trPr");
    const isRowHeader = trPr ? firstChild(trPr, "tblHeader") !== undefined : false;
    const cells: DocxTableCell[] = [];
    for (const tcEl of childElements(trEl, "tc")) {
      const tcPr = firstChild(tcEl, "tcPr");
      const gridSpanEl = tcPr ? firstChild(tcPr, "gridSpan") : undefined;
      const spanRaw = gridSpanEl ? getAttr(gridSpanEl, "val") : undefined;
      const parsedSpan = spanRaw ? Number.parseInt(spanRaw, 10) : 1;
      const colSpan = Number.isInteger(parsedSpan) && parsedSpan > 1 ? parsedSpan : 1;

      const paragraphs: DocxCellParagraph[] = [];
      for (const pEl of childElements(tcEl, "p")) {
        const pPr = firstChild(pEl, "pPr");
        const pStyleVal = pPr ? (getAttr(firstChild(pPr, "pStyle") ?? pPr, "val") ?? "") : "";
        const isCode = styles.get(pStyleVal)?.isCode === true || isMonospaceFont(pStyleVal);
        const { inlines } = parseDocxParagraphInlines(pEl, files, rels, styles, media, isCode);
        const text = extractInlineText(inlines);
        if (inlines.length > 0) {
          paragraphs.push({ runs: inlines, text });
        }
      }
      cells.push({
        paragraphs,
        colSpan,
        ...(isRowHeader ? { isHeader: true } : {}),
      });
    }
    if (cells.length > 0) {
      rows.push({ cells, ...(isRowHeader ? { isHeader: true } : {}) });
    }
  }
  return rows;
}

/** Parse a `.docx` binary buffer into structured blocks, headings, media assets, and plain text. */
export function parseDocxBytes(
  bytes: Uint8Array,
  options: ParseOoxmlOptions = {},
): ParsedDocxDocument {
  const files = safeUnzipOoxml(bytes, options);
  const documentXml = readZipXml(files, "word/document.xml");
  if (documentXml === null) {
    throw new OoxmlParseError("Invalid .docx archive: missing word/document.xml.", "missing_part");
  }
  const body = firstChild(documentXml, "body") ?? documentXml;
  const rels = parseRelationships(files, "word/_rels/document.xml.rels");
  const styles = parseDocxStyles(files);
  const numbering = parseDocxNumbering(files);
  const media = createMediaCollector();

  const blocks: DocxBlock[] = [];
  const headings: DocxHeadingItem[] = [];
  const usedHeadingIds = new Map<string, number>();
  const plainLines: string[] = [];

  const handleParagraph = (pEl: XmlElementNode): void => {
    const pPr = firstChild(pEl, "pPr");
    if (pPr && firstChild(pPr, "pageBreakBefore") !== undefined) {
      blocks.push({ kind: "page_break" });
    }

    const pStyleEl = pPr ? firstChild(pPr, "pStyle") : undefined;
    const pStyleVal = pStyleEl ? (getAttr(pStyleEl, "val") ?? "") : "";
    const paragraphIsCode = styles.get(pStyleVal)?.isCode === true || isMonospaceFont(pStyleVal);

    const { inlines, hasPageBreak } = parseDocxParagraphInlines(
      pEl,
      files,
      rels,
      styles,
      media,
      paragraphIsCode,
    );
    const text = extractInlineText(inlines);
    const trimmed = text.trim();

    // Promote image-only paragraphs to block-level images for clean figure layout.
    const imageInlines = inlines.filter((item): item is DocxImageRun => item.kind === "image");
    if (trimmed.length === 0 && imageInlines.length > 0) {
      for (const img of imageInlines) {
        blocks.push({ kind: "image", mediaId: img.mediaId, ...(img.alt ? { alt: img.alt } : {}) });
      }
      if (hasPageBreak) blocks.push({ kind: "page_break" });
      return;
    }

    if (inlines.length === 0) {
      if (hasPageBreak) blocks.push({ kind: "page_break" });
      return;
    }

    const headingLevel = detectDocxHeadingLevel(pPr, styles);
    if (headingLevel !== null && trimmed.length > 0) {
      const id = slugifyHeading(trimmed, usedHeadingIds);
      headings.push({ id, level: headingLevel, text: trimmed });
      blocks.push({ kind: "heading", id, level: headingLevel, runs: inlines, text: trimmed });
      plainLines.push(trimmed);
      if (hasPageBreak) blocks.push({ kind: "page_break" });
      return;
    }

    const numPr = pPr ? firstChild(pPr, "numPr") : undefined;
    if (numPr !== undefined) {
      const numIdEl = firstChild(numPr, "numId");
      const ilvlEl = firstChild(numPr, "ilvl");
      const numId = numIdEl ? (getAttr(numIdEl, "val") ?? "") : "";
      const levelRaw = ilvlEl ? Number.parseInt(getAttr(ilvlEl, "val") ?? "0", 10) : 0;
      const level = Number.isInteger(levelRaw) && levelRaw >= 0 ? Math.min(levelRaw, 6) : 0;
      const ordered = numbering.get(numId) ?? false;
      blocks.push({ kind: "list_item", ordered, level, runs: inlines, text: trimmed });
      if (trimmed.length > 0) plainLines.push(trimmed);
      if (hasPageBreak) blocks.push({ kind: "page_break" });
      return;
    }

    const jcEl = pPr ? firstChild(pPr, "jc") : undefined;
    const align = mapAlignment(jcEl ? getAttr(jcEl, "val") : undefined);
    blocks.push({
      kind: "paragraph",
      runs: inlines,
      text: trimmed,
      ...(align ? { align } : {}),
    });
    if (trimmed.length > 0) plainLines.push(trimmed);
    if (hasPageBreak) blocks.push({ kind: "page_break" });
  };

  const visitBodyChildren = (container: XmlElementNode): void => {
    for (const child of container.children) {
      if (child.type !== "element") continue;
      if (child.local === "p") {
        handleParagraph(child);
      } else if (child.local === "tbl") {
        const rows = parseDocxTable(child, files, rels, styles, media);
        if (rows.length > 0) {
          blocks.push({ kind: "table", rows });
          for (const row of rows) {
            const rowText = row.cells
              .map((cell) => cell.paragraphs.map((p) => p.text.trim()).join(" "))
              .filter((cellText) => cellText.length > 0)
              .join(" | ");
            if (rowText.length > 0) plainLines.push(rowText);
          }
        }
      } else if (child.local === "sdt") {
        const content = firstChild(child, "sdtContent");
        if (content) visitBodyChildren(content);
      }
    }
  };

  visitBodyChildren(body);

  return {
    format: "docx",
    title: headings[0]?.text ?? null,
    blocks,
    headings,
    media: media.assets,
    plainText: plainLines.join("\n"),
  };
}

/* ==================== PPTX Parser ==================== */

const DEFAULT_SLIDE_WIDTH_EMU = 9_144_000; // 10 in (16:9 widescreen width)
const DEFAULT_SLIDE_HEIGHT_EMU = 5_143_500; // 5.625 in

function extractPptxBox(
  shapeEl: XmlElementNode,
  slideWidthEmu: number,
  slideHeightEmu: number,
): PptxBoxPercent | undefined {
  const spPr = firstChild(shapeEl, "spPr");
  const xfrm = (spPr ? firstChild(spPr, "xfrm") : undefined) ?? firstChild(shapeEl, "xfrm");
  if (!xfrm) return undefined;
  const off = firstChild(xfrm, "off");
  const ext = firstChild(xfrm, "ext");
  if (!off || !ext) return undefined;
  const xRaw = Number.parseInt(getAttr(off, "x") ?? "", 10);
  const yRaw = Number.parseInt(getAttr(off, "y") ?? "", 10);
  const cxRaw = Number.parseInt(getAttr(ext, "cx") ?? "", 10);
  const cyRaw = Number.parseInt(getAttr(ext, "cy") ?? "", 10);
  if (
    !Number.isFinite(xRaw) ||
    !Number.isFinite(yRaw) ||
    !Number.isFinite(cxRaw) ||
    !Number.isFinite(cyRaw) ||
    cxRaw <= 0 ||
    cyRaw <= 0
  ) {
    return undefined;
  }
  const clampPct = (val: number): number => Math.max(0, Math.min(100, Number(val.toFixed(2))));
  return {
    x: clampPct((xRaw / slideWidthEmu) * 100),
    y: clampPct((yRaw / slideHeightEmu) * 100),
    w: clampPct((cxRaw / slideWidthEmu) * 100),
    h: clampPct((cyRaw / slideHeightEmu) * 100),
  };
}

function parseDrawingTextParagraphs(
  txBody: XmlElementNode,
  rels: ReadonlyMap<string, OoxmlRelationship>,
): PptxTextParagraph[] {
  const paragraphs: PptxTextParagraph[] = [];
  for (const pEl of childElements(txBody, "p")) {
    const pPr = firstChild(pEl, "pPr");
    const lvlRaw = pPr ? Number.parseInt(getAttr(pPr, "lvl") ?? "0", 10) : 0;
    const level = Number.isInteger(lvlRaw) && lvlRaw >= 0 ? Math.min(lvlRaw, 6) : 0;
    const align = mapAlignment(pPr ? getAttr(pPr, "algn") : undefined);

    let bullet: "unordered" | "ordered" | undefined;
    if (pPr) {
      if (firstChild(pPr, "buNone") !== undefined) {
        bullet = undefined;
      } else if (firstChild(pPr, "buAutoNum") !== undefined) {
        bullet = "ordered";
      } else if (
        firstChild(pPr, "buChar") !== undefined ||
        firstChild(pPr, "buBlip") !== undefined
      ) {
        bullet = "unordered";
      }
    }

    const runs: DocxTextRun[] = [];
    for (const child of pEl.children) {
      if (child.type !== "element") continue;
      if (child.local === "r" || child.local === "fld") {
        const rPr = firstChild(child, "rPr");
        const tEl = firstChild(child, "t");
        const text = tEl ? collectNodeText(tEl) : "";
        if (text.length === 0) continue;
        const bold = rPr ? getAttr(rPr, "b") === "1" || getAttr(rPr, "b") === "true" : false;
        const italic = rPr ? getAttr(rPr, "i") === "1" || getAttr(rPr, "i") === "true" : false;
        const uAttr = rPr ? getAttr(rPr, "u") : undefined;
        const underline = uAttr !== undefined && uAttr.toLowerCase() !== "none";
        const strikeAttr = rPr ? getAttr(rPr, "strike") : undefined;
        const strike = strikeAttr !== undefined && strikeAttr.toLowerCase() !== "nostrike";
        const latinEl = rPr ? firstChild(rPr, "latin") : undefined;
        const typeface = latinEl ? (getAttr(latinEl, "typeface") ?? "") : "";
        const code = isMonospaceFont(typeface);

        const hlink = rPr ? firstChild(rPr, "hlinkClick") : undefined;
        const linkRelId = hlink ? getRelAttr(hlink, "id") : undefined;
        const linkRel = linkRelId ? rels.get(linkRelId) : undefined;
        const href = linkRel ? sanitizeSafeUrl(linkRel.target) : undefined;

        runs.push({
          kind: "text",
          text,
          ...(bold ? { bold: true } : {}),
          ...(italic ? { italic: true } : {}),
          ...(underline ? { underline: true } : {}),
          ...(strike ? { strike: true } : {}),
          ...(code ? { code: true } : {}),
          ...(href ? { href } : {}),
        });
      } else if (child.local === "br") {
        runs.push({ kind: "text", text: "\n" });
      }
    }

    const text = runs.map((run) => run.text).join("");
    if (text.trim().length > 0) {
      paragraphs.push({
        runs,
        text: text.trim(),
        level,
        ...(bullet ? { bullet } : {}),
        ...(align ? { align } : {}),
      });
    }
  }
  return paragraphs;
}

function parsePptxTable(
  tblEl: XmlElementNode,
  rels: ReadonlyMap<string, OoxmlRelationship>,
): DocxTableRow[] {
  const rows: DocxTableRow[] = [];
  const trNodes = childElements(tblEl, "tr");
  trNodes.forEach((trEl, rowIndex) => {
    const cells: DocxTableCell[] = [];
    for (const tcEl of childElements(trEl, "tc")) {
      if (getAttr(tcEl, "hMerge") === "1" || getAttr(tcEl, "hMerge") === "true") continue;
      const spanRaw = getAttr(tcEl, "gridSpan");
      const parsedSpan = spanRaw ? Number.parseInt(spanRaw, 10) : 1;
      const colSpan = Number.isInteger(parsedSpan) && parsedSpan > 1 ? parsedSpan : 1;
      const txBody = firstChild(tcEl, "txBody");
      const paragraphs: DocxCellParagraph[] = txBody
        ? parseDrawingTextParagraphs(txBody, rels).map((p) => ({ runs: p.runs, text: p.text }))
        : [];
      cells.push({
        paragraphs,
        colSpan,
        ...(rowIndex === 0 ? { isHeader: true } : {}),
      });
    }
    if (cells.length > 0) {
      rows.push({ cells, ...(rowIndex === 0 ? { isHeader: true } : {}) });
    }
  });
  return rows;
}

function splitZipPartPath(partPath: string): { readonly dir: string; readonly name: string } {
  const slash = partPath.lastIndexOf("/");
  return slash >= 0
    ? { dir: partPath.slice(0, slash), name: partPath.slice(slash + 1) }
    : { dir: "", name: partPath };
}

function getShapePlaceholderType(sp: XmlElementNode): string {
  const nvSpPr = firstChild(sp, "nvSpPr");
  const nvPr = nvSpPr ? firstChild(nvSpPr, "nvPr") : undefined;
  const ph = nvPr ? firstChild(nvPr, "ph") : undefined;
  return (ph ? getAttr(ph, "type") : undefined)?.toLowerCase() ?? "";
}

function extractPptxNotesText(
  files: Readonly<Record<string, Uint8Array>>,
  slideRels: ReadonlyMap<string, OoxmlRelationship>,
  slideDir: string,
): string {
  let notesPath: string | null = null;
  for (const rel of slideRels.values()) {
    if (
      rel.type.toLowerCase().includes("notesslide") ||
      rel.target.toLowerCase().includes("notesslide")
    ) {
      notesPath = resolveZipRelativePath(slideDir, rel.target);
      if (notesPath !== null) break;
    }
  }
  if (notesPath === null) return "";
  const notesXml = readZipXml(files, notesPath);
  if (notesXml === null) return "";

  const { dir, name } = splitZipPartPath(notesPath);
  const notesRels = parseRelationships(files, `${dir}/_rels/${name}.rels`);
  const lines: string[] = [];
  for (const sp of findDescendants(notesXml, "sp")) {
    const phType = getShapePlaceholderType(sp);
    if (phType === "sldnum" || phType === "sldimg" || phType === "hdr" || phType === "ftr")
      continue;
    const txBody = firstChild(sp, "txBody");
    if (!txBody) continue;
    for (const para of parseDrawingTextParagraphs(txBody, notesRels)) {
      if (para.text.length > 0) lines.push(para.text);
    }
  }
  return lines.join("\n").trim();
}

function resolvePptxSlidePaths(files: Readonly<Record<string, Uint8Array>>): {
  readonly slidePaths: string[];
  readonly slideWidthEmu: number;
  readonly slideHeightEmu: number;
} {
  let slideWidthEmu = DEFAULT_SLIDE_WIDTH_EMU;
  let slideHeightEmu = DEFAULT_SLIDE_HEIGHT_EMU;
  const slidePaths: string[] = [];

  const presXml = readZipXml(files, "ppt/presentation.xml");
  const presRels = parseRelationships(files, "ppt/_rels/presentation.xml.rels");

  if (presXml !== null) {
    const sldSz = firstChild(presXml, "sldSz");
    if (sldSz) {
      const cx = Number.parseInt(getAttr(sldSz, "cx") ?? "", 10);
      const cy = Number.parseInt(getAttr(sldSz, "cy") ?? "", 10);
      if (Number.isFinite(cx) && cx > 0 && Number.isFinite(cy) && cy > 0) {
        slideWidthEmu = cx;
        slideHeightEmu = cy;
      }
    }

    const sldIdLst = firstChild(presXml, "sldIdLst");
    if (sldIdLst) {
      for (const sldId of childElements(sldIdLst, "sldId")) {
        const relId = getRelAttr(sldId, "id");
        if (!relId) continue;
        const rel = presRels.get(relId);
        if (!rel || rel.targetMode === "external") continue;
        const resolved = resolveZipRelativePath("ppt", rel.target);
        if (resolved && files[resolved] !== undefined) {
          slidePaths.push(resolved);
        }
      }
    }
  }

  if (slidePaths.length === 0) {
    const fallback = Object.keys(files)
      .filter((name) => /^ppt\/slides\/slide\d+\.xml$/iu.test(name))
      .sort((a, b) => {
        const numA = Number.parseInt(/slide(\d+)\.xml$/iu.exec(a)?.[1] ?? "0", 10);
        const numB = Number.parseInt(/slide(\d+)\.xml$/iu.exec(b)?.[1] ?? "0", 10);
        return numA - numB;
      });
    slidePaths.push(...fallback);
  }

  return { slidePaths, slideWidthEmu, slideHeightEmu };
}

/** Parse a `.pptx` binary buffer into ordered slides, structured shapes/tables/images, and speaker notes. */
export function parsePptxBytes(bytes: Uint8Array, options: ParseOoxmlOptions = {}): ParsedPptxDeck {
  const files = safeUnzipOoxml(bytes, options);
  const { slidePaths, slideWidthEmu, slideHeightEmu } = resolvePptxSlidePaths(files);
  if (slidePaths.length === 0) {
    throw new OoxmlParseError("Invalid .pptx archive: no slides found.", "missing_part");
  }

  const media = createMediaCollector();
  const slides: ParsedPptxSlide[] = [];

  slidePaths.forEach((slidePath, idx) => {
    const slideXml = readZipXml(files, slidePath);
    if (slideXml === null) return;

    const { dir, name } = splitZipPartPath(slidePath);
    const slideDir = dir || "ppt/slides";
    const slideRels = parseRelationships(files, `${slideDir}/_rels/${name}.rels`);

    const cSld = firstChild(slideXml, "cSld");
    const spTree = cSld ? firstChild(cSld, "spTree") : undefined;
    const elements: PptxSlideElement[] = [];
    let slideTitle = "";

    const visitTree = (container: XmlElementNode): void => {
      for (const child of container.children) {
        if (child.type !== "element") continue;

        if (child.local === "grpSp") {
          visitTree(child);
          continue;
        }

        if (child.local === "sp") {
          const phType = getShapePlaceholderType(child);
          if (phType === "sldnum" || phType === "dt") continue;

          const txBody = firstChild(child, "txBody");
          if (!txBody) continue;
          const paragraphs = parseDrawingTextParagraphs(txBody, slideRels);
          if (paragraphs.length === 0) continue;

          const role: "title" | "subtitle" | "body" | "caption" =
            phType === "title" || phType === "ctrtitle"
              ? "title"
              : phType === "subtitle"
                ? "subtitle"
                : phType === "ftr"
                  ? "caption"
                  : "body";
          if (role === "title" && slideTitle.length === 0) {
            slideTitle = paragraphs
              .map((p) => p.text)
              .join(" ")
              .trim();
          }
          const box = extractPptxBox(child, slideWidthEmu, slideHeightEmu);
          elements.push({
            kind: "text",
            role,
            paragraphs,
            ...(box ? { box } : {}),
          });
          continue;
        }

        if (child.local === "pic") {
          const blipFill = firstChild(child, "blipFill");
          const blip = blipFill ? firstChild(blipFill, "blip") : findDescendants(child, "blip")[0];
          const embedId = blip
            ? (getRelAttr(blip, "embed") ?? getRelAttr(blip, "link"))
            : undefined;
          const nvPicPr = firstChild(child, "nvPicPr");
          const cNvPr = nvPicPr ? firstChild(nvPicPr, "cNvPr") : undefined;
          const alt =
            (cNvPr ? (getAttr(cNvPr, "descr") ?? getAttr(cNvPr, "name")) : undefined)?.trim() ||
            undefined;
          const mediaId = resolveRelMediaId(embedId, slideDir, files, slideRels, media, alt);
          if (mediaId !== null) {
            const box = extractPptxBox(child, slideWidthEmu, slideHeightEmu);
            elements.push({
              kind: "image",
              mediaId,
              ...(alt ? { alt } : {}),
              ...(box ? { box } : {}),
            });
          }
          continue;
        }

        if (child.local === "graphicFrame") {
          const tables = findDescendants(child, "tbl");
          const box = extractPptxBox(child, slideWidthEmu, slideHeightEmu);
          for (const tbl of tables) {
            const rows = parsePptxTable(tbl, slideRels);
            if (rows.length > 0) {
              elements.push({
                kind: "table",
                rows,
                ...(box ? { box } : {}),
              });
            }
          }
        }
      }
    };

    if (spTree) visitTree(spTree);

    if (slideTitle.length === 0) {
      const firstText = elements.find((el) => el.kind === "text");
      if (firstText && firstText.kind === "text") {
        slideTitle = firstText.paragraphs[0]?.text.slice(0, 80) ?? "";
      }
    }

    const notes = extractPptxNotesText(files, slideRels, slideDir);
    const plainParts: string[] = [];
    for (const el of elements) {
      if (el.kind === "text") {
        for (const para of el.paragraphs) plainParts.push(para.text);
      } else if (el.kind === "table") {
        for (const row of el.rows) {
          plainParts.push(
            row.cells.map((c) => c.paragraphs.map((p) => p.text).join(" ")).join(" | "),
          );
        }
      }
    }

    slides.push({
      index: idx + 1,
      title: slideTitle,
      elements,
      notes,
      plainText: plainParts.filter((line) => line.length > 0).join("\n"),
    });
  });

  return {
    format: "pptx",
    title: slides[0]?.title || null,
    slideWidthEmu,
    slideHeightEmu,
    aspectRatio: slideWidthEmu / slideHeightEmu,
    slides,
    media: media.assets,
  };
}
