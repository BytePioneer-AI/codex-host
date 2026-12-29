/** Pure client-side Office document exporters: OOXML (.docx) builder and print-ready PDF HTML builder. */
import { strToU8, zipSync } from "fflate";
import { marked, type Token, type Tokens } from "marked";

export const DOCX_MIME_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

export interface OfficeDocumentExportOptions {
  readonly title: string;
  readonly markdown: string;
}

const USABLE_CONTENT_WIDTH_TWIPS = 9638; // A4 (11906) - left/right margins (2 * 1134)
const INVALID_XML_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\uFFFE\uFFFF]/gu;
const LONE_SURROGATE_RE =
  /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF]))|(?:(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/gu;

/** Strips illegal XML 1.0 characters and escapes XML entities. */
function escapeXml(raw: string): string {
  return raw
    .replace(INVALID_XML_CONTROL_RE, "")
    .replace(LONE_SURROGATE_RE, "")
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&apos;");
}

function escapeHtml(raw: string): string {
  return raw
    .replace(INVALID_XML_CONTROL_RE, "")
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

function isSafeExternalUrl(href: string): boolean {
  const trimmed = href.trim();
  if (trimmed.length === 0) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:"
    );
  } catch {
    return false;
  }
}

interface InlineRunStyle {
  readonly bold?: boolean | undefined;
  readonly italic?: boolean | undefined;
  readonly strike?: boolean | undefined;
  readonly code?: boolean | undefined;
  readonly link?: boolean | undefined;
  readonly color?: string | undefined;
}

interface DocxHyperlinkRel {
  readonly id: string;
  readonly target: string;
}

interface DocxOrderedListSpec {
  readonly numId: number;
  readonly start: number;
}

interface DocxBuildContext {
  readonly hyperlinks: DocxHyperlinkRel[];
  readonly orderedLists: DocxOrderedListSpec[];
  nextRelSeq: number;
  nextOrderedNumId: number;
}

function createDocxBuildContext(): DocxBuildContext {
  return {
    hyperlinks: [],
    orderedLists: [],
    nextRelSeq: 3, // rId1 = styles.xml, rId2 = numbering.xml
    nextOrderedNumId: 2, // numId 1 = unordered bullets
  };
}

function registerHyperlink(ctx: DocxBuildContext, target: string): string {
  const id = `rId${ctx.nextRelSeq}`;
  ctx.nextRelSeq += 1;
  ctx.hyperlinks.push({ id, target });
  return id;
}

function registerOrderedList(ctx: DocxBuildContext, start: number): number {
  const numId = ctx.nextOrderedNumId;
  ctx.nextOrderedNumId += 1;
  ctx.orderedLists.push({ numId, start: Number.isInteger(start) && start >= 1 ? start : 1 });
  return numId;
}

function renderRunProperties(style: InlineRunStyle): string {
  const parts: string[] = [];
  if (style.code) {
    parts.push('<w:rStyle w:val="InlineCode"/>');
  } else if (style.link) {
    parts.push('<w:rStyle w:val="Hyperlink"/>');
  }
  if (style.bold) parts.push("<w:b/><w:bCs/>");
  if (style.italic) parts.push("<w:i/><w:iCs/>");
  if (style.strike) parts.push("<w:strike/>");
  if (style.color && !style.link) {
    parts.push(`<w:color w:val="${style.color}"/>`);
  }
  return parts.length > 0 ? `<w:rPr>${parts.join("")}</w:rPr>` : "";
}

function renderTextRun(text: string, style: InlineRunStyle): string {
  const normalized = text.replace(/\r\n?/gu, "\n");
  if (normalized.length === 0) return "";
  const rPr = renderRunProperties(style);
  const lines = normalized.split("\n");
  const pieces: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.length > 0) {
      pieces.push(`<w:t xml:space="preserve">${escapeXml(line)}</w:t>`);
    }
    if (i < lines.length - 1) {
      pieces.push("<w:br/>");
    }
  }
  return pieces.length > 0 ? `<w:r>${rPr}${pieces.join("")}</w:r>` : "";
}

function renderInlineTokens(
  tokens: readonly Token[],
  ctx: DocxBuildContext,
  style: InlineRunStyle = {},
): string {
  const out: string[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case "text": {
        const textToken = token as Tokens.Text;
        if (Array.isArray(textToken.tokens) && textToken.tokens.length > 0) {
          out.push(renderInlineTokens(textToken.tokens, ctx, style));
        } else {
          out.push(renderTextRun(textToken.text, style));
        }
        break;
      }
      case "escape": {
        const escToken = token as Tokens.Escape;
        out.push(renderTextRun(escToken.text, style));
        break;
      }
      case "strong": {
        const strongToken = token as Tokens.Strong;
        const inner = Array.isArray(strongToken.tokens)
          ? renderInlineTokens(strongToken.tokens, ctx, { ...style, bold: true })
          : renderTextRun(strongToken.text, { ...style, bold: true });
        out.push(inner);
        break;
      }
      case "em": {
        const emToken = token as Tokens.Em;
        const inner = Array.isArray(emToken.tokens)
          ? renderInlineTokens(emToken.tokens, ctx, { ...style, italic: true })
          : renderTextRun(emToken.text, { ...style, italic: true });
        out.push(inner);
        break;
      }
      case "del": {
        const delToken = token as Tokens.Del;
        const inner = Array.isArray(delToken.tokens)
          ? renderInlineTokens(delToken.tokens, ctx, { ...style, strike: true })
          : renderTextRun(delToken.text, { ...style, strike: true });
        out.push(inner);
        break;
      }
      case "codespan": {
        const codeToken = token as Tokens.Codespan;
        out.push(renderTextRun(codeToken.text, { ...style, code: true }));
        break;
      }
      case "br": {
        out.push("<w:r><w:br/></w:r>");
        break;
      }
      case "link": {
        const linkToken = token as Tokens.Link;
        const href = (linkToken.href ?? "").trim();
        const linkStyle: InlineRunStyle = { ...style, link: true };
        const labelRuns =
          Array.isArray(linkToken.tokens) && linkToken.tokens.length > 0
            ? renderInlineTokens(linkToken.tokens, ctx, linkStyle)
            : renderTextRun(linkToken.text || href, linkStyle);
        if (isSafeExternalUrl(href)) {
          const rId = registerHyperlink(ctx, href);
          out.push(`<w:hyperlink r:id="${rId}" w:history="1">${labelRuns}</w:hyperlink>`);
        } else {
          out.push(labelRuns);
          if (href.length > 0 && href !== linkToken.text) {
            out.push(renderTextRun(` (${href})`, { ...style, color: "6B7280" }));
          }
        }
        break;
      }
      case "image": {
        const imgToken = token as Tokens.Image;
        const alt = imgToken.text?.trim() || imgToken.title?.trim() || imgToken.href?.trim() || "";
        if (alt.length > 0) {
          out.push(renderTextRun(`[${alt}]`, { ...style, italic: true, color: "6B7280" }));
        }
        break;
      }
      case "html": {
        const htmlToken = token as Tokens.HTML;
        if (/^<br\s*\/?>$/iu.test(htmlToken.text.trim())) {
          out.push("<w:r><w:br/></w:r>");
        } else {
          out.push(renderTextRun(htmlToken.text, style));
        }
        break;
      }
      default: {
        const generic = token as Tokens.Generic;
        if (Array.isArray(generic.tokens) && generic.tokens.length > 0) {
          out.push(renderInlineTokens(generic.tokens, ctx, style));
        } else if (typeof generic.text === "string" && generic.text.length > 0) {
          out.push(renderTextRun(generic.text, style));
        } else if (typeof generic.raw === "string" && generic.raw.length > 0) {
          out.push(renderTextRun(generic.raw, style));
        }
        break;
      }
    }
  }
  return out.join("");
}

interface ParagraphOptions {
  readonly styleId?: string | undefined;
  readonly pPrExtra?: string | undefined;
  readonly quoteDepth?: number | undefined;
  readonly align?: "left" | "center" | "right" | null | undefined;
  readonly numId?: number | undefined;
  readonly numLevel?: number | undefined;
}

function renderParagraph(runsXml: string, options: ParagraphOptions = {}): string {
  const pPrParts: string[] = [];
  if (options.styleId) {
    pPrParts.push(`<w:pStyle w:val="${options.styleId}"/>`);
  }
  if (options.numId !== undefined) {
    const level = Math.max(0, Math.min(8, options.numLevel ?? 0));
    pPrParts.push(
      `<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${options.numId}"/></w:numPr>`,
    );
  }
  if (options.quoteDepth !== undefined && options.quoteDepth > 0) {
    const indent = 360 * options.quoteDepth;
    pPrParts.push(
      '<w:pBdr><w:left w:val="single" w:sz="18" w:space="10" w:color="D1D5DB"/></w:pBdr>',
      '<w:shd w:val="clear" w:color="auto" w:fill="F9FAFB"/>',
      `<w:ind w:left="${indent}" w:right="180"/>`,
      '<w:spacing w:before="60" w:after="100" w:line="300" w:lineRule="auto"/>',
    );
  }
  if (options.align === "center" || options.align === "right" || options.align === "left") {
    pPrParts.push(`<w:jc w:val="${options.align}"/>`);
  }
  if (options.pPrExtra) {
    pPrParts.push(options.pPrExtra);
  }
  const pPr = pPrParts.length > 0 ? `<w:pPr>${pPrParts.join("")}</w:pPr>` : "";
  return `<w:p>${pPr}${runsXml}</w:p>`;
}

function renderHeadingBlock(
  token: Tokens.Heading,
  ctx: DocxBuildContext,
  quoteDepth: number,
): string {
  const depth = Math.max(1, Math.min(6, token.depth));
  const styleId = `Heading${depth}`;
  const runs =
    Array.isArray(token.tokens) && token.tokens.length > 0
      ? renderInlineTokens(token.tokens, ctx)
      : renderTextRun(token.text, {});
  return renderParagraph(runs, { styleId, quoteDepth });
}

function renderCodeBlock(token: Tokens.Code, quoteDepth: number): string {
  const normalized = token.text.replace(/\r\n?/gu, "\n").replace(/\t/gu, "  ");
  const lines = normalized.split("\n");
  const baseIndent = quoteDepth > 0 ? 360 * quoteDepth + 120 : 120;
  const paragraphs: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const isFirst = i === 0;
    const isLast = i === lines.length - 1;
    const borderTop = isFirst
      ? '<w:top w:val="single" w:sz="4" w:space="6" w:color="E5E7EB"/>'
      : "";
    const borderBottom = isLast
      ? '<w:bottom w:val="single" w:sz="4" w:space="6" w:color="E5E7EB"/>'
      : "";
    const pPrExtra = [
      `<w:pBdr>${borderTop}${borderBottom}<w:left w:val="single" w:sz="4" w:space="8" w:color="E5E7EB"/><w:right w:val="single" w:sz="4" w:space="8" w:color="E5E7EB"/></w:pBdr>`,
      '<w:shd w:val="clear" w:color="auto" w:fill="F6F8FA"/>',
      `<w:ind w:left="${baseIndent}" w:right="120"/>`,
      `<w:spacing w:before="${isFirst ? 120 : 0}" w:after="${isLast ? 140 : 0}" w:line="260" w:lineRule="auto"/>`,
    ].join("");
    const run =
      line.length > 0
        ? `<w:r><w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r>`
        : '<w:r><w:t xml:space="preserve"> </w:t></w:r>';
    paragraphs.push(renderParagraph(run, { styleId: "CodeBlock", pPrExtra }));
  }

  return paragraphs.join("");
}

function renderHrBlock(): string {
  return renderParagraph("", {
    pPrExtra:
      '<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="D1D5DB"/></w:pBdr><w:spacing w:before="140" w:after="160"/>',
  });
}

function estimatePlainCellWidth(cell: Tokens.TableCell): number {
  const text = (cell.text ?? "").trim();
  let weight = 0;
  for (const ch of text) {
    weight += ch.charCodeAt(0) > 0x2e7f ? 2 : 1;
  }
  return Math.max(4, Math.min(48, weight));
}

function computeTableColumnWidths(table: Tokens.Table): readonly number[] {
  const colCount = Math.max(table.header.length, ...table.rows.map((row) => row.length));
  if (colCount <= 0) return [];

  const weights = new Array<number>(colCount).fill(6);
  for (let c = 0; c < table.header.length; c += 1) {
    const cell = table.header[c];
    if (cell) weights[c] = Math.max(weights[c] ?? 6, estimatePlainCellWidth(cell));
  }
  for (const row of table.rows) {
    for (let c = 0; c < row.length; c += 1) {
      const cell = row[c];
      if (cell) weights[c] = Math.max(weights[c] ?? 6, estimatePlainCellWidth(cell));
    }
  }

  const totalWeight = weights.reduce((sum, value) => sum + value, 0) || colCount;
  const minColWidth = Math.min(1200, Math.floor(USABLE_CONTENT_WIDTH_TWIPS / colCount));
  const rawWidths = weights.map((w) =>
    Math.max(minColWidth, Math.round((w / totalWeight) * USABLE_CONTENT_WIDTH_TWIPS)),
  );
  const rawSum = rawWidths.reduce((sum, value) => sum + value, 0);
  const scale = USABLE_CONTENT_WIDTH_TWIPS / rawSum;
  const scaled = rawWidths.map((w) => Math.max(400, Math.floor(w * scale)));
  const diff = USABLE_CONTENT_WIDTH_TWIPS - scaled.reduce((sum, value) => sum + value, 0);
  if (scaled.length > 0) {
    scaled[scaled.length - 1] = (scaled[scaled.length - 1] ?? 0) + diff;
  }
  return scaled;
}

function renderTableBlock(token: Tokens.Table, ctx: DocxBuildContext): string {
  const colWidths = computeTableColumnWidths(token);
  if (colWidths.length === 0) return "";

  const tblGrid = `<w:tblGrid>${colWidths.map((w) => `<w:gridCol w:w="${w}"/>`).join("")}</w:tblGrid>`;
  const tblPr = [
    "<w:tblPr>",
    `<w:tblW w:w="${USABLE_CONTENT_WIDTH_TWIPS}" w:type="dxa"/>`,
    '<w:tblLayout w:type="autofit"/>',
    "<w:tblBorders>",
    '<w:top w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>',
    '<w:left w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>',
    '<w:bottom w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>',
    '<w:right w:val="single" w:sz="4" w:space="0" w:color="D1D5DB"/>',
    '<w:insideH w:val="single" w:sz="4" w:space="0" w:color="E5E7EB"/>',
    '<w:insideV w:val="single" w:sz="4" w:space="0" w:color="E5E7EB"/>',
    "</w:tblBorders>",
    "<w:tblCellMar>",
    '<w:top w:w="90" w:type="dxa"/>',
    '<w:left w:w="130" w:type="dxa"/>',
    '<w:bottom w:w="90" w:type="dxa"/>',
    '<w:right w:w="130" w:type="dxa"/>',
    "</w:tblCellMar>",
    "</w:tblPr>",
  ].join("");

  const renderCell = (
    cell: Tokens.TableCell | undefined,
    width: number,
    isHeader: boolean,
    align: "left" | "center" | "right" | null | undefined,
  ): string => {
    const shd = isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/>' : "";
    const tcPr = `<w:tcPr><w:tcW w:w="${width}" w:type="dxa"/>${shd}<w:vAlign w:val="center"/></w:tcPr>`;
    const cellStyle: InlineRunStyle = isHeader ? { bold: true, color: "111827" } : {};
    const runs =
      cell && Array.isArray(cell.tokens) && cell.tokens.length > 0
        ? renderInlineTokens(cell.tokens, ctx, cellStyle)
        : cell && cell.text.length > 0
          ? renderTextRun(cell.text, cellStyle)
          : "";
    const pXml = renderParagraph(runs, {
      align: cell?.align ?? align ?? "left",
      pPrExtra: '<w:spacing w:before="20" w:after="20" w:line="260" w:lineRule="auto"/>',
    });
    return `<w:tc>${tcPr}${pXml}</w:tc>`;
  };

  const rowsXml: string[] = [];
  if (token.header.length > 0) {
    const headerCells = colWidths
      .map((width, index) => renderCell(token.header[index], width, true, token.align[index]))
      .join("");
    rowsXml.push(`<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>${headerCells}</w:tr>`);
  }

  for (const row of token.rows) {
    const bodyCells = colWidths
      .map((width, index) => renderCell(row[index], width, false, token.align[index]))
      .join("");
    rowsXml.push(`<w:tr><w:trPr><w:cantSplit/></w:trPr>${bodyCells}</w:tr>`);
  }

  const spacerAfter = renderParagraph("", {
    pPrExtra: '<w:spacing w:before="0" w:after="100"/>',
  });
  return `<w:tbl>${tblPr}${tblGrid}${rowsXml.join("")}</w:tbl>${spacerAfter}`;
}

function renderListBlock(
  token: Tokens.List,
  ctx: DocxBuildContext,
  level: number,
  quoteDepth: number,
  inheritedOrderedNumId?: number,
): string {
  const numId = token.ordered
    ? (inheritedOrderedNumId ??
      registerOrderedList(ctx, typeof token.start === "number" ? token.start : 1))
    : 1;
  const clampedLevel = Math.max(0, Math.min(8, level));
  const blocks: string[] = [];

  for (const item of token.items) {
    const taskPrefix = item.task ? (item.checked ? "☑ " : "☐ ") : "";
    let emittedPrimary = false;

    for (const child of item.tokens) {
      if (child.type === "list") {
        const nestedList = child as Tokens.List;
        blocks.push(
          renderListBlock(
            nestedList,
            ctx,
            clampedLevel + 1,
            quoteDepth,
            nestedList.ordered && token.ordered ? numId : undefined,
          ),
        );
      } else if (child.type === "paragraph" || child.type === "text") {
        const inlineSource = child as Tokens.Paragraph | Tokens.Text;
        const prefixRun =
          !emittedPrimary && taskPrefix.length > 0 ? renderTextRun(taskPrefix, {}) : "";
        const runs =
          Array.isArray(inlineSource.tokens) && inlineSource.tokens.length > 0
            ? renderInlineTokens(inlineSource.tokens, ctx)
            : renderTextRun(inlineSource.text, {});
        if (!emittedPrimary) {
          blocks.push(
            renderParagraph(`${prefixRun}${runs}`, {
              styleId: "ListParagraph",
              numId,
              numLevel: clampedLevel,
              quoteDepth,
            }),
          );
          emittedPrimary = true;
        } else {
          blocks.push(
            renderParagraph(runs, {
              quoteDepth,
              pPrExtra: `<w:ind w:left="${(clampedLevel + 1) * 420}"/>`,
            }),
          );
        }
      } else if (child.type === "space") {
        // Ignore inter-item spacing tokens.
      } else {
        if (!emittedPrimary && taskPrefix.length > 0) {
          blocks.push(
            renderParagraph(renderTextRun(taskPrefix, {}), {
              styleId: "ListParagraph",
              numId,
              numLevel: clampedLevel,
              quoteDepth,
            }),
          );
          emittedPrimary = true;
        }
        blocks.push(renderBlockTokens([child], ctx, quoteDepth));
      }
    }

    if (!emittedPrimary) {
      const fallbackText = `${taskPrefix}${item.text ?? ""}`.trim();
      blocks.push(
        renderParagraph(renderTextRun(fallbackText, {}), {
          styleId: "ListParagraph",
          numId,
          numLevel: clampedLevel,
          quoteDepth,
        }),
      );
    }
  }

  return blocks.join("");
}

function renderBlockTokens(
  tokens: readonly Token[],
  ctx: DocxBuildContext,
  quoteDepth = 0,
): string {
  const out: string[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case "space":
      case "def":
        break;
      case "heading":
        out.push(renderHeadingBlock(token as Tokens.Heading, ctx, quoteDepth));
        break;
      case "paragraph": {
        const para = token as Tokens.Paragraph;
        const style: InlineRunStyle = quoteDepth > 0 ? { color: "4B5563" } : {};
        const runs =
          Array.isArray(para.tokens) && para.tokens.length > 0
            ? renderInlineTokens(para.tokens, ctx, style)
            : renderTextRun(para.text, style);
        out.push(renderParagraph(runs, { quoteDepth }));
        break;
      }
      case "text": {
        const textToken = token as Tokens.Text;
        const style: InlineRunStyle = quoteDepth > 0 ? { color: "4B5563" } : {};
        const runs =
          Array.isArray(textToken.tokens) && textToken.tokens.length > 0
            ? renderInlineTokens(textToken.tokens, ctx, style)
            : renderTextRun(textToken.text, style);
        out.push(renderParagraph(runs, { quoteDepth }));
        break;
      }
      case "blockquote": {
        const quote = token as Tokens.Blockquote;
        if (Array.isArray(quote.tokens) && quote.tokens.length > 0) {
          out.push(renderBlockTokens(quote.tokens, ctx, quoteDepth + 1));
        } else if (quote.text.trim().length > 0) {
          out.push(
            renderParagraph(renderTextRun(quote.text, { color: "4B5563" }), {
              quoteDepth: quoteDepth + 1,
            }),
          );
        }
        break;
      }
      case "list":
        out.push(renderListBlock(token as Tokens.List, ctx, 0, quoteDepth));
        break;
      case "code":
        out.push(renderCodeBlock(token as Tokens.Code, quoteDepth));
        break;
      case "table":
        out.push(renderTableBlock(token as Tokens.Table, ctx));
        break;
      case "hr":
        out.push(renderHrBlock());
        break;
      case "html": {
        const htmlToken = token as Tokens.HTML;
        const stripped = htmlToken.text.replace(/<[^>]+>/gu, "").trim();
        if (stripped.length > 0) {
          out.push(renderParagraph(renderTextRun(stripped, {}), { quoteDepth }));
        }
        break;
      }
      default: {
        const generic = token as Tokens.Generic;
        if (typeof generic.text === "string" && generic.text.trim().length > 0) {
          out.push(renderParagraph(renderTextRun(generic.text, {}), { quoteDepth }));
        }
        break;
      }
    }
  }
  return out.join("");
}

function buildContentTypesXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '<Default Extension="xml" ContentType="application/xml"/>',
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>',
    '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>',
    '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>',
    "</Types>",
  ].join("");
}

function buildRootRelsXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>',
    "</Relationships>",
  ].join("");
}

function buildDocumentRelsXml(hyperlinks: readonly DocxHyperlinkRel[]): string {
  const linkRels = hyperlinks.map(
    (link) =>
      `<Relationship Id="${link.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escapeXml(link.target)}" TargetMode="External"/>`,
  );
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>',
    ...linkRels,
    "</Relationships>",
  ].join("");
}

function buildStylesXml(): string {
  const headingStyle = (
    level: number,
    sizeHalfPt: number,
    before: number,
    after: number,
    color: string,
  ): string =>
    [
      `<w:style w:type="paragraph" w:styleId="Heading${level}">`,
      `<w:name w:val="heading ${level}"/>`,
      '<w:basedOn w:val="Normal"/>',
      '<w:next w:val="Normal"/>',
      `<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="${before}" w:after="${after}" w:line="276" w:lineRule="auto"/><w:outlineLvl w:val="${level - 1}"/></w:pPr>`,
      `<w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="PingFang SC" w:cs="Arial"/><w:b/><w:bCs/><w:color w:val="${color}"/><w:sz w:val="${sizeHalfPt}"/><w:szCs w:val="${sizeHalfPt}"/></w:rPr>`,
      "</w:style>",
    ].join("");

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    "<w:docDefaults>",
    "<w:rPrDefault><w:rPr>",
    '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei" w:cs="Arial"/>',
    '<w:color w:val="1F2937"/>',
    '<w:sz w:val="21"/>',
    '<w:szCs w:val="21"/>',
    '<w:lang w:val="en-US" w:eastAsia="zh-CN"/>',
    "</w:rPr></w:rPrDefault>",
    '<w:pPrDefault><w:pPr><w:spacing w:before="0" w:after="140" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault>',
    "</w:docDefaults>",
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal">',
    '<w:name w:val="Normal"/>',
    "<w:qFormat/>",
    "</w:style>",
    headingStyle(1, 36, 320, 160, "111827"),
    headingStyle(2, 30, 280, 120, "111827"),
    headingStyle(3, 25, 220, 100, "1F2937"),
    headingStyle(4, 22, 180, 80, "374151"),
    headingStyle(5, 21, 140, 60, "374151"),
    headingStyle(6, 20, 120, 60, "4B5563"),
    '<w:style w:type="paragraph" w:styleId="ListParagraph">',
    '<w:name w:val="List Paragraph"/>',
    '<w:basedOn w:val="Normal"/>',
    '<w:pPr><w:spacing w:before="20" w:after="80" w:line="290" w:lineRule="auto"/></w:pPr>',
    "</w:style>",
    '<w:style w:type="paragraph" w:styleId="CodeBlock">',
    '<w:name w:val="Code Block"/>',
    '<w:basedOn w:val="Normal"/>',
    '<w:pPr><w:spacing w:before="0" w:after="0" w:line="260" w:lineRule="auto"/></w:pPr>',
    '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="PingFang SC" w:cs="Courier New"/><w:color w:val="1F2937"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr>',
    "</w:style>",
    '<w:style w:type="character" w:styleId="InlineCode">',
    '<w:name w:val="Inline Code"/>',
    '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="PingFang SC" w:cs="Courier New"/><w:color w:val="111827"/><w:shd w:val="clear" w:color="auto" w:fill="F3F4F6"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr>',
    "</w:style>",
    '<w:style w:type="character" w:styleId="Hyperlink">',
    '<w:name w:val="Hyperlink"/>',
    '<w:rPr><w:color w:val="0969DA"/><w:u w:val="single"/></w:rPr>',
    "</w:style>",
    "</w:styles>",
  ].join("");
}

function buildNumberingXml(orderedLists: readonly DocxOrderedListSpec[]): string {
  const bullets = ["•", "◦", "▪"];
  const bulletLevels = Array.from({ length: 9 }, (_, ilvl) => {
    const left = (ilvl + 1) * 420;
    const glyph = bullets[ilvl % bullets.length] ?? "•";
    return [
      `<w:lvl w:ilvl="${ilvl}">`,
      '<w:start w:val="1"/>',
      '<w:numFmt w:val="bullet"/>',
      `<w:lvlText w:val="${glyph}"/>`,
      '<w:lvlJc w:val="left"/>',
      `<w:pPr><w:ind w:left="${left}" w:hanging="240"/></w:pPr>`,
      '<w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="PingFang SC" w:cs="Arial"/></w:rPr>',
      "</w:lvl>",
    ].join("");
  }).join("");

  const orderedFormats = ["decimal", "lowerLetter", "lowerRoman"];
  const orderedLevels = Array.from({ length: 9 }, (_, ilvl) => {
    const left = (ilvl + 1) * 420;
    const fmt = orderedFormats[ilvl % orderedFormats.length] ?? "decimal";
    return [
      `<w:lvl w:ilvl="${ilvl}">`,
      '<w:start w:val="1"/>',
      `<w:numFmt w:val="${fmt}"/>`,
      `<w:lvlText w:val="%${ilvl + 1}."/>`,
      '<w:lvlJc w:val="left"/>',
      `<w:pPr><w:ind w:left="${left}" w:hanging="280"/></w:pPr>`,
      "</w:lvl>",
    ].join("");
  }).join("");

  const orderedNums = orderedLists.map(
    (spec) =>
      `<w:num w:numId="${spec.numId}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="${spec.start}"/></w:lvlOverride></w:num>`,
  );

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">',
    `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${bulletLevels}</w:abstractNum>`,
    `<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${orderedLevels}</w:abstractNum>`,
    '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>',
    ...orderedNums,
    "</w:numbering>",
  ].join("");
}

function hasLeadingH1Token(tokens: readonly Token[]): boolean {
  for (const token of tokens) {
    if (token.type === "space" || token.type === "def") continue;
    return token.type === "heading" && (token as Tokens.Heading).depth === 1;
  }
  return false;
}

/** Builds a standards-compliant OpenXML (.docx) Blob from Markdown without any server roundtrip. */
export function buildMarkdownDocxBlob(options: OfficeDocumentExportOptions): Blob {
  const tokens = marked.lexer(options.markdown, { gfm: true, breaks: false });
  const ctx = createDocxBuildContext();
  const bodyChunks: string[] = [];

  const trimmedTitle = options.title.trim();
  if (trimmedTitle.length > 0 && !hasLeadingH1Token(tokens)) {
    bodyChunks.push(renderParagraph(renderTextRun(trimmedTitle, {}), { styleId: "Heading1" }));
  }

  const rendered = renderBlockTokens(tokens, ctx, 0);
  if (rendered.length > 0) {
    bodyChunks.push(rendered);
  }
  if (bodyChunks.length === 0) {
    bodyChunks.push("<w:p/>");
  }

  const documentXml = [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
    "<w:body>",
    bodyChunks.join(""),
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1247" w:right="1134" w:bottom="1247" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>',
    "</w:body>",
    "</w:document>",
  ].join("");

  const archive = zipSync(
    {
      "[Content_Types].xml": strToU8(buildContentTypesXml()),
      "_rels/.rels": strToU8(buildRootRelsXml()),
      "word/_rels/document.xml.rels": strToU8(buildDocumentRelsXml(ctx.hyperlinks)),
      "word/styles.xml": strToU8(buildStylesXml()),
      "word/numbering.xml": strToU8(buildNumberingXml(ctx.orderedLists)),
      "word/document.xml": strToU8(documentXml),
    },
    { level: 6 },
  );

  return new Blob([new Uint8Array(archive)], { type: DOCX_MIME_TYPE });
}

const ALLOWED_PRINT_TAGS = new Set([
  "a",
  "abbr",
  "article",
  "b",
  "blockquote",
  "br",
  "caption",
  "code",
  "col",
  "colgroup",
  "dd",
  "del",
  "details",
  "dfn",
  "div",
  "dl",
  "dt",
  "em",
  "figcaption",
  "figure",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "i",
  "img",
  "input",
  "ins",
  "kbd",
  "li",
  "mark",
  "ol",
  "p",
  "pre",
  "q",
  "s",
  "samp",
  "section",
  "small",
  "span",
  "strong",
  "sub",
  "summary",
  "sup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "u",
  "ul",
  "var",
]);

const DROP_SUBTREE_TAGS = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "embed",
  "applet",
  "form",
  "noscript",
  "svg",
  "math",
  "template",
  "meta",
  "link",
  "base",
]);

const ALLOWED_PRINT_ATTRS = new Set([
  "align",
  "alt",
  "checked",
  "class",
  "colspan",
  "disabled",
  "height",
  "href",
  "id",
  "rowspan",
  "src",
  "start",
  "title",
  "type",
  "width",
]);

function isSafePrintUrl(raw: string, attrName: string): boolean {
  const trimmed = raw.trim().replace(/[\u0000-\u0020]+/gu, "");
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith("#") || trimmed.startsWith("/")) return true;
  if (/^https?:/iu.test(trimmed)) return true;
  if (attrName === "href" && /^mailto:/iu.test(trimmed)) return true;
  if (attrName === "src" && /^data:image\/(?:png|jpeg|jpg|gif|webp);base64,/iu.test(trimmed)) {
    return true;
  }
  return !/^[a-z][a-z0-9+.-]*:/iu.test(trimmed);
}

function sanitizeDomNode(node: Node): void {
  const children = [...node.childNodes];
  for (const child of children) {
    if (child.nodeType === 8) {
      child.parentNode?.removeChild(child);
      continue;
    }
    if (child.nodeType !== 1) continue;
    const el = child as Element;
    const tag = el.tagName.toLowerCase();
    if (DROP_SUBTREE_TAGS.has(tag)) {
      el.parentNode?.removeChild(el);
      continue;
    }
    if (!ALLOWED_PRINT_TAGS.has(tag)) {
      sanitizeDomNode(el);
      while (el.firstChild) {
        el.parentNode?.insertBefore(el.firstChild, el);
      }
      el.parentNode?.removeChild(el);
      continue;
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on") || !ALLOWED_PRINT_ATTRS.has(name)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === "href" || name === "src") {
        if (!isSafePrintUrl(attr.value, name)) {
          el.removeAttribute(attr.name);
        }
      } else if (tag === "input" && name === "type" && attr.value.toLowerCase() !== "checkbox") {
        el.parentNode?.removeChild(el);
        break;
      }
    }
    if (el.parentNode !== null) {
      sanitizeDomNode(el);
    }
  }
}

function sanitizePrintableHtmlFallback(html: string): string {
  // Deterministic non-DOM fallback (e.g., Node unit tests): strip disallowed tags & any event/unsafe attrs.
  let cleaned = html
    .replace(
      /<(script|iframe|object|embed|applet|style|form|noscript|svg|math|template)\b[^>]*>[\s\S]*?<\/\1\s*>/giu,
      "",
    )
    .replace(/<!--[\s\S]*?-->/gu, "");
  cleaned = cleaned.replace(
    /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)([^>]*)>/gu,
    (_full, slash: string, rawTag: string, rawAttrs: string) => {
      const tag = rawTag.toLowerCase();
      if (!ALLOWED_PRINT_TAGS.has(tag)) return "";
      if (slash) return `</${tag}>`;
      const safeAttrs: string[] = [];
      const attrRe =
        /(?:^|[\s/])([a-zA-Z][a-zA-Z0-9:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`/]+)))?/gu;
      let match: RegExpExecArray | null;
      while ((match = attrRe.exec(rawAttrs)) !== null) {
        const name = match[1]!.toLowerCase();
        const value = match[2] ?? match[3] ?? match[4] ?? "";
        if (name.startsWith("on") || !ALLOWED_PRINT_ATTRS.has(name)) continue;
        if ((name === "href" || name === "src") && !isSafePrintUrl(value, name)) continue;
        if (tag === "input" && name === "type" && value.toLowerCase() !== "checkbox") return "";
        safeAttrs.push(`${name}="${escapeHtml(value)}"`);
      }
      return safeAttrs.length > 0 ? `<${tag} ${safeAttrs.join(" ")}>` : `<${tag}>`;
    },
  );
  return cleaned;
}

/** Allowlist-sanitizes rendered HTML via DOMParser (with strict fallback) so no scripts or handlers survive. */
function sanitizePrintableHtml(html: string): string {
  if (typeof DOMParser === "function") {
    const parser = new DOMParser();
    const doc = parser.parseFromString(
      `<!doctype html><html><body>${html}</body></html>`,
      "text/html",
    );
    sanitizeDomNode(doc.body);
    return doc.body.innerHTML;
  }
  return sanitizePrintableHtmlFallback(html);
}

const PRINT_STYLESHEET = `
@page {
  size: A4;
  margin: 18mm 16mm;
}
*, *::before, *::after {
  box-sizing: border-box;
}
html, body {
  margin: 0;
  padding: 0;
  background: #ffffff;
  color: #1f2937;
  font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Segoe UI", Calibri, Arial, sans-serif;
  font-size: 10.5pt;
  line-height: 1.65;
  -webkit-font-smoothing: antialiased;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}
.doc-sheet {
  max-width: 178mm;
  margin: 0 auto;
  padding: 6mm 0;
}
h1, h2, h3, h4, h5, h6 {
  color: #111827;
  font-weight: 600;
  line-height: 1.32;
  margin: 1.4em 0 0.55em;
  break-after: avoid;
  page-break-after: avoid;
}
h1 { font-size: 20pt; margin-top: 0; padding-bottom: 0.35em; border-bottom: 1px solid #e5e7eb; }
h2 { font-size: 15pt; }
h3 { font-size: 12.5pt; }
h4 { font-size: 11pt; color: #374151; }
h5, h6 { font-size: 10.5pt; color: #4b5563; }
p {
  margin: 0 0 0.8em;
  orphans: 3;
  widows: 3;
}
ul, ol {
  margin: 0 0 0.9em;
  padding-left: 1.6em;
}
li {
  margin: 0.25em 0;
  orphans: 3;
  widows: 3;
}
li > ul, li > ol {
  margin: 0.25em 0 0.25em;
}
blockquote {
  margin: 0.9em 0;
  padding: 0.55em 0.95em;
  border-left: 3px solid #d1d5db;
  background: #f9fafb;
  color: #4b5563;
  break-inside: avoid;
  page-break-inside: avoid;
}
blockquote > :last-child {
  margin-bottom: 0;
}
code {
  font-family: "JetBrains Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 9pt;
  background: #f3f4f6;
  color: #111827;
  padding: 0.12em 0.36em;
  border-radius: 3px;
  font-variant-ligatures: none;
}
pre {
  margin: 0.9em 0;
  padding: 0.8em 1em;
  background: #f6f8fa;
  border: 1px solid #e5e7eb;
  border-radius: 5px;
  overflow-x: hidden;
  white-space: pre-wrap;
  word-break: break-word;
  break-inside: avoid;
  page-break-inside: avoid;
}
pre code {
  background: transparent;
  padding: 0;
  border-radius: 0;
  font-size: 8.8pt;
  line-height: 1.55;
}
table {
  width: 100%;
  border-collapse: collapse;
  margin: 1em 0;
  font-size: 9.5pt;
}
thead {
  display: table-header-group;
}
tr {
  break-inside: avoid;
  page-break-inside: avoid;
}
th, td {
  border: 1px solid #d1d5db;
  padding: 6px 9px;
  text-align: left;
  vertical-align: top;
}
th {
  background: #f3f4f6;
  color: #111827;
  font-weight: 600;
}
hr {
  border: 0;
  border-top: 1px solid #d1d5db;
  margin: 1.4em 0;
}
a {
  color: #0969da;
  text-decoration: underline;
  word-break: break-word;
}
img {
  max-width: 100%;
  height: auto;
  break-inside: avoid;
  page-break-inside: avoid;
}
@media print {
  .doc-sheet {
    max-width: none;
    padding: 0;
  }
  a {
    text-decoration: none;
  }
}
`.trim();

/** Builds a self-contained, sanitized, print-styled HTML document suitable for PDF printing. */
export function buildPrintableDocumentHtml(options: OfficeDocumentExportOptions): string {
  const tokens = marked.lexer(options.markdown, { gfm: true, breaks: false });
  const rawBody = marked.parse(options.markdown, { gfm: true, breaks: false, async: false });
  const sanitizedBody = sanitizePrintableHtml(typeof rawBody === "string" ? rawBody : "");
  const trimmedTitle = options.title.trim();
  const escapedTitle = escapeHtml(trimmedTitle || "Document");
  const leadingTitleHtml =
    trimmedTitle.length > 0 && !hasLeadingH1Token(tokens) ? `<h1>${escapedTitle}</h1>` : "";

  return [
    "<!doctype html>",
    '<html lang="zh-CN">',
    "<head>",
    '<meta charset="utf-8">',
    "<meta http-equiv=\"Content-Security-Policy\" content=\"script-src 'none'; object-src 'none';\">",
    `<title>${escapedTitle}</title>`,
    `<style>${PRINT_STYLESHEET}</style>`,
    "</head>",
    "<body>",
    `<article class="doc-sheet">${leadingTitleHtml}${sanitizedBody}</article>`,
    "</body>",
    "</html>",
  ].join("\n");
}

/** Prints Markdown as PDF using an isolated hidden iframe and cleans it up after printing. */
export async function printMarkdownAsPdf(options: OfficeDocumentExportOptions): Promise<void> {
  if (typeof document === "undefined" || !document.body) {
    throw new Error("Print export is only available in a browser environment.");
  }

  const html = buildPrintableDocumentHtml(options);
  const iframe = document.createElement("iframe");
  iframe.setAttribute("sandbox", "allow-same-origin allow-modals");
  iframe.setAttribute("aria-hidden", "true");
  iframe.tabIndex = -1;
  iframe.style.position = "fixed";
  iframe.style.right = "0";
  iframe.style.bottom = "0";
  iframe.style.width = "0";
  iframe.style.height = "0";
  iframe.style.border = "0";
  iframe.style.opacity = "0";
  iframe.style.pointerEvents = "none";

  let cleaned = false;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
    iframe.remove();
  };

  try {
    await new Promise<void>((resolve, reject) => {
      const loadTimeout = setTimeout(() => {
        resolve();
      }, 2500);

      iframe.onload = () => {
        clearTimeout(loadTimeout);
        resolve();
      };
      iframe.onerror = () => {
        clearTimeout(loadTimeout);
        reject(new Error("Failed to load printable document frame."));
      };

      document.body.appendChild(iframe);
      iframe.srcdoc = html;
    });

    const frameWindow = iframe.contentWindow;
    if (!frameWindow || typeof frameWindow.print !== "function") {
      throw new Error("Browser print API is unavailable.");
    }

    const onAfterPrint = () => {
      window.removeEventListener("afterprint", onAfterPrint);
      cleanup();
    };
    frameWindow.addEventListener?.("afterprint", onAfterPrint, { once: true });
    window.addEventListener("afterprint", onAfterPrint, { once: true });
    fallbackTimer = setTimeout(() => {
      window.removeEventListener("afterprint", onAfterPrint);
      cleanup();
    }, 30_000);

    frameWindow.focus();
    frameWindow.print();
  } catch (error) {
    cleanup();
    throw error;
  }
}
