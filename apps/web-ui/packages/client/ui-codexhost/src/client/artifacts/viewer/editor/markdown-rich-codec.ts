/** Lossless GFM Markdown <-> ProseMirror document codec for Artifact WYSIWYG editing. */
import { marked, type Token, type Tokens } from "marked";
import {
  Mark,
  Node as PMNode,
  Schema,
  type DOMOutputSpec,
  type MarkSpec,
  type NodeSpec,
} from "prosemirror-model";

export type TableCellAlign = "left" | "center" | "right" | null;

/**
 * Validates and normalizes link hrefs for the rich-text Markdown editor.
 * Allows only `http:`, `https:`, `mailto:`, `#fragment`, and safe relative paths
 * (rejecting protocol-relative `//` and any unrecognized/dangerous scheme such as `javascript:` or `data:`).
 */
export function sanitizeRichLinkHref(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/[\u0000-\u001f\u007f]+/gu, "").trim();
  if (cleaned.length === 0) return null;
  if (cleaned.startsWith("//") || cleaned.startsWith("\\\\")) return null;
  if (cleaned.startsWith("#")) return cleaned;

  const firstDelim = cleaned.search(/[/?#]/u);
  const prefix = firstDelim === -1 ? cleaned : cleaned.slice(0, firstDelim);
  const colonIndex = prefix.indexOf(":");
  if (colonIndex === -1) {
    return cleaned;
  }

  const scheme = prefix.slice(0, colonIndex).toLowerCase();
  if (scheme === "http" || scheme === "https" || scheme === "mailto") {
    return cleaned;
  }
  return null;
}

function parseAlignAttr(dom: HTMLElement): TableCellAlign {
  const raw = dom.getAttribute("data-align") ?? dom.getAttribute("align");
  if (raw === "left" || raw === "center" || raw === "right") return raw;
  return null;
}

const nodes: Record<string, NodeSpec> = {
  doc: {
    content: "block+",
  },
  paragraph: {
    content: "inline*",
    group: "block",
    parseDOM: [{ tag: "p" }],
    toDOM(): DOMOutputSpec {
      return ["p", 0];
    },
  },
  heading: {
    attrs: { level: { default: 1 } },
    content: "inline*",
    group: "block",
    defining: true,
    parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({
      tag: `h${level}`,
      attrs: { level },
    })),
    toDOM(node): DOMOutputSpec {
      const level = Math.min(6, Math.max(1, Number(node.attrs.level) || 1));
      return [`h${level}`, 0];
    },
  },
  blockquote: {
    content: "block+",
    group: "block",
    defining: true,
    parseDOM: [{ tag: "blockquote" }],
    toDOM(): DOMOutputSpec {
      return ["blockquote", 0];
    },
  },
  code_block: {
    attrs: { params: { default: "" } },
    content: "text*",
    marks: "",
    group: "block",
    code: true,
    defining: true,
    parseDOM: [
      {
        tag: "pre",
        preserveWhitespace: "full",
        getAttrs(dom): { params: string } {
          if (!(dom instanceof HTMLElement)) return { params: "" };
          const explicit = dom.getAttribute("data-lang");
          if (explicit !== null) return { params: explicit };
          const codeEl = dom.querySelector("code");
          const className = codeEl?.className ?? "";
          const match = /\blanguage-([^\s]+)/u.exec(className);
          return { params: match?.[1] ?? "" };
        },
      },
    ],
    toDOM(node): DOMOutputSpec {
      const params = typeof node.attrs.params === "string" ? node.attrs.params : "";
      const attrs = params.length > 0 ? { "data-lang": params } : {};
      return ["pre", attrs, ["code", 0]];
    },
  },
  horizontal_rule: {
    group: "block",
    parseDOM: [{ tag: "hr" }],
    toDOM(): DOMOutputSpec {
      return ["hr"];
    },
  },
  bullet_list: {
    content: "list_item+",
    group: "block",
    parseDOM: [{ tag: "ul" }],
    toDOM(): DOMOutputSpec {
      return ["ul", 0];
    },
  },
  ordered_list: {
    attrs: { order: { default: 1 } },
    content: "list_item+",
    group: "block",
    parseDOM: [
      {
        tag: "ol",
        getAttrs(dom): { order: number } {
          if (!(dom instanceof HTMLElement)) return { order: 1 };
          const start = dom.getAttribute("start");
          const parsed = start !== null ? Number.parseInt(start, 10) : 1;
          return { order: Number.isFinite(parsed) && parsed > 0 ? parsed : 1 };
        },
      },
    ],
    toDOM(node): DOMOutputSpec {
      const order = Number(node.attrs.order) || 1;
      return order === 1 ? ["ol", 0] : ["ol", { start: String(order) }, 0];
    },
  },
  list_item: {
    attrs: { checked: { default: null } },
    content: "block+",
    defining: true,
    parseDOM: [
      {
        tag: "li",
        getAttrs(dom): { checked: boolean | null } {
          if (!(dom instanceof HTMLElement)) return { checked: null };
          const attr = dom.getAttribute("data-checked");
          if (attr === "true") return { checked: true };
          if (attr === "false") return { checked: false };
          return { checked: null };
        },
      },
    ],
    toDOM(node): DOMOutputSpec {
      const checked = node.attrs.checked as boolean | null;
      if (checked === true || checked === false) {
        return ["li", { "data-checked": String(checked) }, 0];
      }
      return ["li", 0];
    },
  },
  table: {
    content: "table_row+",
    group: "block",
    isolating: true,
    parseDOM: [{ tag: "table" }],
    toDOM(): DOMOutputSpec {
      return ["table", ["tbody", 0]];
    },
  },
  table_row: {
    content: "(table_header | table_cell)+",
    parseDOM: [{ tag: "tr" }],
    toDOM(): DOMOutputSpec {
      return ["tr", 0];
    },
  },
  table_header: {
    attrs: { align: { default: null } },
    content: "inline*",
    isolating: true,
    parseDOM: [
      {
        tag: "th",
        getAttrs(dom): { align: TableCellAlign } {
          return { align: dom instanceof HTMLElement ? parseAlignAttr(dom) : null };
        },
      },
    ],
    toDOM(node): DOMOutputSpec {
      const align = node.attrs.align as TableCellAlign;
      return align ? ["th", { "data-align": align }, 0] : ["th", 0];
    },
  },
  table_cell: {
    attrs: { align: { default: null } },
    content: "inline*",
    isolating: true,
    parseDOM: [
      {
        tag: "td",
        getAttrs(dom): { align: TableCellAlign } {
          return { align: dom instanceof HTMLElement ? parseAlignAttr(dom) : null };
        },
      },
    ],
    toDOM(node): DOMOutputSpec {
      const align = node.attrs.align as TableCellAlign;
      return align ? ["td", { "data-align": align }, 0] : ["td", 0];
    },
  },
  hard_break: {
    inline: true,
    group: "inline",
    selectable: false,
    parseDOM: [{ tag: "br" }],
    toDOM(): DOMOutputSpec {
      return ["br"];
    },
  },
  text: {
    group: "inline",
  },
};

const marks: Record<string, MarkSpec> = {
  link: {
    attrs: {
      href: {},
      title: { default: null },
    },
    inclusive: false,
    parseDOM: [
      {
        tag: "a[href]",
        getAttrs(dom): { href: string; title: string | null } | false {
          if (!(dom instanceof HTMLElement)) return false;
          const safeHref = sanitizeRichLinkHref(dom.getAttribute("href") ?? "");
          if (safeHref === null) return false;
          return {
            href: safeHref,
            title: dom.getAttribute("title"),
          };
        },
      },
    ],
    toDOM(mark): DOMOutputSpec {
      const rawHref = typeof mark.attrs.href === "string" ? mark.attrs.href : "";
      const safeHref = sanitizeRichLinkHref(rawHref);
      const title =
        typeof mark.attrs.title === "string" && mark.attrs.title.length > 0
          ? mark.attrs.title
          : undefined;
      if (safeHref === null) {
        return title !== undefined ? ["span", { title }, 0] : ["span", 0];
      }
      return [
        "a",
        title !== undefined
          ? { href: safeHref, title, rel: "noopener noreferrer" }
          : { href: safeHref, rel: "noopener noreferrer" },
        0,
      ];
    },
  },
  strong: {
    parseDOM: [
      { tag: "strong" },
      {
        tag: "b",
        getAttrs: (dom) =>
          dom instanceof HTMLElement && dom.style.fontWeight !== "normal" ? null : false,
      },
    ],
    toDOM(): DOMOutputSpec {
      return ["strong", 0];
    },
  },
  em: {
    parseDOM: [{ tag: "i" }, { tag: "em" }],
    toDOM(): DOMOutputSpec {
      return ["em", 0];
    },
  },
  strike: {
    parseDOM: [{ tag: "del" }, { tag: "s" }, { tag: "strike" }],
    toDOM(): DOMOutputSpec {
      return ["del", 0];
    },
  },
  code: {
    parseDOM: [{ tag: "code" }],
    toDOM(): DOMOutputSpec {
      return ["code", 0];
    },
  },
  raw_markdown: {
    inclusive: false,
    parseDOM: [{ tag: "span[data-raw-md]" }],
    toDOM(): DOMOutputSpec {
      return ["span", { "data-raw-md": "true" }, 0];
    },
  },
};

export const richMarkdownSchema = new Schema({ nodes, marks });

function appendTextWithBreaks(text: string, activeMarks: readonly Mark[], out: PMNode[]): void {
  if (text.length === 0) return;
  const parts = text.split("\n");
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i] ?? "";
    if (part.length > 0) {
      out.push(richMarkdownSchema.text(part, activeMarks));
    }
    if (i < parts.length - 1) {
      out.push(richMarkdownSchema.nodes.hard_break!.create());
    }
  }
}

function addMarkUnique(activeMarks: readonly Mark[], mark: Mark): readonly Mark[] {
  return mark.addToSet(activeMarks);
}

function parseInlineTokens(
  tokens: readonly Token[] | undefined,
  activeMarks: readonly Mark[],
): PMNode[] {
  if (!tokens || tokens.length === 0) return [];
  const out: PMNode[] = [];
  for (const token of tokens) {
    switch (token.type) {
      case "text": {
        const textToken = token as Tokens.Text;
        if (textToken.tokens && textToken.tokens.length > 0) {
          out.push(...parseInlineTokens(textToken.tokens, activeMarks));
        } else if (textToken.text.length > 0) {
          appendTextWithBreaks(textToken.text, activeMarks, out);
        }
        break;
      }
      case "escape": {
        const escToken = token as Tokens.Escape;
        if (escToken.text.length > 0) {
          out.push(richMarkdownSchema.text(escToken.text, activeMarks));
        }
        break;
      }
      case "strong": {
        const strongToken = token as Tokens.Strong;
        const nextMarks = addMarkUnique(activeMarks, richMarkdownSchema.marks.strong!.create());
        out.push(...parseInlineTokens(strongToken.tokens, nextMarks));
        break;
      }
      case "em": {
        const emToken = token as Tokens.Em;
        const nextMarks = addMarkUnique(activeMarks, richMarkdownSchema.marks.em!.create());
        out.push(...parseInlineTokens(emToken.tokens, nextMarks));
        break;
      }
      case "del": {
        const delToken = token as Tokens.Del;
        const nextMarks = addMarkUnique(activeMarks, richMarkdownSchema.marks.strike!.create());
        out.push(...parseInlineTokens(delToken.tokens, nextMarks));
        break;
      }
      case "codespan": {
        const codeToken = token as Tokens.Codespan;
        if (codeToken.text.length > 0) {
          const nextMarks = addMarkUnique(activeMarks, richMarkdownSchema.marks.code!.create());
          out.push(richMarkdownSchema.text(codeToken.text, nextMarks));
        }
        break;
      }
      case "link": {
        const linkToken = token as Tokens.Link;
        const safeHref = sanitizeRichLinkHref(linkToken.href ?? "");
        const nextMarks =
          safeHref !== null
            ? addMarkUnique(
                activeMarks,
                richMarkdownSchema.marks.link!.create({
                  href: safeHref,
                  title: linkToken.title ?? null,
                }),
              )
            : activeMarks;
        if (linkToken.tokens && linkToken.tokens.length > 0) {
          out.push(...parseInlineTokens(linkToken.tokens, nextMarks));
        } else if (linkToken.text.length > 0) {
          out.push(richMarkdownSchema.text(linkToken.text, nextMarks));
        }
        break;
      }
      case "br": {
        out.push(richMarkdownSchema.nodes.hard_break!.create());
        break;
      }
      case "html": {
        const htmlToken = token as Tokens.HTML;
        if (/^<br\s*\/?>$/iu.test(htmlToken.raw.trim())) {
          out.push(richMarkdownSchema.nodes.hard_break!.create());
        } else if (htmlToken.raw.length > 0) {
          const rawMarks = addMarkUnique(
            activeMarks,
            richMarkdownSchema.marks.raw_markdown!.create(),
          );
          appendTextWithBreaks(htmlToken.raw, rawMarks, out);
        }
        break;
      }
      case "image": {
        const imgToken = token as Tokens.Image;
        const isInlineImageSyntax = /^\s*!\[[^\]]*\]\(/u.test(imgToken.raw);
        let raw: string;
        if (isInlineImageSyntax) {
          raw = imgToken.raw;
        } else {
          const formattedHref = /[\s()]/u.test(imgToken.href)
            ? `<${imgToken.href}>`
            : imgToken.href;
          const titlePart =
            typeof imgToken.title === "string" && imgToken.title.length > 0
              ? ` "${imgToken.title.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`
              : "";
          raw = `![${imgToken.text}](${formattedHref}${titlePart})`;
        }
        const rawMarks = addMarkUnique(
          activeMarks,
          richMarkdownSchema.marks.raw_markdown!.create(),
        );
        out.push(richMarkdownSchema.text(raw, rawMarks));
        break;
      }
      default: {
        const raw = typeof token.raw === "string" ? token.raw : "";
        if (raw.length > 0) {
          const rawMarks = addMarkUnique(
            activeMarks,
            richMarkdownSchema.marks.raw_markdown!.create(),
          );
          appendTextWithBreaks(raw, rawMarks, out);
        }
        break;
      }
    }
  }
  return out;
}

function buildParagraphFromRaw(raw: string): PMNode {
  const trimmed = raw.replace(/\n+$/u, "");
  const children: PMNode[] = [];
  appendTextWithBreaks(trimmed, [richMarkdownSchema.marks.raw_markdown!.create()], children);
  return richMarkdownSchema.nodes.paragraph!.create(null, children);
}

function parseTableToken(token: Tokens.Table): PMNode {
  const colCount = Math.max(token.header.length, ...token.rows.map((row) => row.length));
  if (colCount === 0) {
    return buildParagraphFromRaw(token.raw);
  }

  const headerCells: PMNode[] = [];
  for (let i = 0; i < colCount; i += 1) {
    const cell = token.header[i];
    const align: TableCellAlign = token.align[i] ?? null;
    const inline = cell ? parseInlineTokens(cell.tokens, []) : [];
    headerCells.push(richMarkdownSchema.nodes.table_header!.create({ align }, inline));
  }
  const rows: PMNode[] = [richMarkdownSchema.nodes.table_row!.create(null, headerCells)];

  for (const row of token.rows) {
    const bodyCells: PMNode[] = [];
    for (let i = 0; i < colCount; i += 1) {
      const cell = row[i];
      const align: TableCellAlign = token.align[i] ?? null;
      const inline = cell ? parseInlineTokens(cell.tokens, []) : [];
      bodyCells.push(richMarkdownSchema.nodes.table_cell!.create({ align }, inline));
    }
    rows.push(richMarkdownSchema.nodes.table_row!.create(null, bodyCells));
  }

  return richMarkdownSchema.nodes.table!.create(null, rows);
}

function parseBlockTokens(tokens: readonly Token[]): PMNode[] {
  const blocks: PMNode[] = [];

  for (const token of tokens) {
    switch (token.type) {
      case "space":
      case "checkbox":
        break;

      case "heading": {
        const headingToken = token as Tokens.Heading;
        const level = Math.min(6, Math.max(1, headingToken.depth || 1));
        const inline = parseInlineTokens(headingToken.tokens, []);
        blocks.push(richMarkdownSchema.nodes.heading!.create({ level }, inline));
        break;
      }

      case "paragraph": {
        const paraToken = token as Tokens.Paragraph;
        const inline = parseInlineTokens(paraToken.tokens, []);
        blocks.push(richMarkdownSchema.nodes.paragraph!.create(null, inline));
        break;
      }

      case "text": {
        const textToken = token as Tokens.Text;
        const inline = textToken.tokens
          ? parseInlineTokens(textToken.tokens, [])
          : (() => {
              const items: PMNode[] = [];
              appendTextWithBreaks(textToken.text, [], items);
              return items;
            })();
        blocks.push(richMarkdownSchema.nodes.paragraph!.create(null, inline));
        break;
      }

      case "blockquote": {
        const quoteToken = token as Tokens.Blockquote;
        const inner = parseBlockTokens(quoteToken.tokens ?? []);
        const content = inner.length > 0 ? inner : [richMarkdownSchema.nodes.paragraph!.create()];
        blocks.push(richMarkdownSchema.nodes.blockquote!.create(null, content));
        break;
      }

      case "code": {
        const codeToken = token as Tokens.Code;
        const params = typeof codeToken.lang === "string" ? codeToken.lang.trim() : "";
        const textNodes =
          codeToken.text.length > 0 ? [richMarkdownSchema.text(codeToken.text)] : [];
        blocks.push(richMarkdownSchema.nodes.code_block!.create({ params }, textNodes));
        break;
      }

      case "hr": {
        blocks.push(richMarkdownSchema.nodes.horizontal_rule!.create());
        break;
      }

      case "list": {
        const listToken = token as Tokens.List;
        const listItems: PMNode[] = [];
        for (const item of listToken.items) {
          const itemBlocks = parseBlockTokens(item.tokens ?? []);
          const content =
            itemBlocks.length > 0 ? itemBlocks : [richMarkdownSchema.nodes.paragraph!.create()];
          const checked: boolean | null = item.task ? Boolean(item.checked) : null;
          listItems.push(richMarkdownSchema.nodes.list_item!.create({ checked }, content));
        }
        if (listItems.length > 0) {
          if (listToken.ordered) {
            const order =
              typeof listToken.start === "number" && Number.isFinite(listToken.start)
                ? listToken.start
                : 1;
            blocks.push(richMarkdownSchema.nodes.ordered_list!.create({ order }, listItems));
          } else {
            blocks.push(richMarkdownSchema.nodes.bullet_list!.create(null, listItems));
          }
        }
        break;
      }

      case "table": {
        blocks.push(parseTableToken(token as Tokens.Table));
        break;
      }

      case "def": {
        // Marked resolves reference links into link tokens; keep unreferenced defs only if non-empty raw?
        // Actually preserving raw defs would duplicate resolved links, so skip resolved defs.
        break;
      }

      case "html": {
        const htmlToken = token as Tokens.HTML;
        const trimmed = htmlToken.raw.replace(/\n+$/u, "");
        if (trimmed.length > 0) {
          blocks.push(buildParagraphFromRaw(trimmed));
        }
        break;
      }

      default: {
        const raw = typeof token.raw === "string" ? token.raw.replace(/\n+$/u, "") : "";
        if (raw.length > 0) {
          blocks.push(buildParagraphFromRaw(raw));
        }
        break;
      }
    }
  }

  return blocks;
}

/** Parses Markdown text into a ProseMirror document using marked's GFM lexer. */
export function parseMarkdownToRichDoc(markdown: string): PMNode {
  const normalized = markdown.replace(/\r\n?/gu, "\n");
  if (normalized.trim().length === 0) {
    return richMarkdownSchema.nodes.doc!.create(null, [
      richMarkdownSchema.nodes.paragraph!.create(),
    ]);
  }
  const tokens = marked.lexer(normalized, { gfm: true, breaks: false });
  const blocks = parseBlockTokens(tokens);
  if (blocks.length === 0) {
    return richMarkdownSchema.nodes.doc!.create(null, [
      richMarkdownSchema.nodes.paragraph!.create(),
    ]);
  }
  return richMarkdownSchema.nodes.doc!.create(null, blocks);
}

const MARK_ORDER: Readonly<Record<string, number>> = {
  link: 0,
  strong: 1,
  em: 2,
  strike: 3,
  code: 4,
};

function sortMarks(markList: readonly Mark[]): Mark[] {
  return [...markList].sort(
    (a, b) => (MARK_ORDER[a.type.name] ?? 99) - (MARK_ORDER[b.type.name] ?? 99),
  );
}

function marksEqual(a: Mark, b: Mark): boolean {
  return a.eq(b);
}

function formatCodeSpan(raw: string): string {
  const matches = raw.match(/`+/gu);
  const longest = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  const fence = "`".repeat(longest + 1);
  const needsSpace =
    raw.startsWith("`") ||
    raw.endsWith("`") ||
    (raw.startsWith(" ") && raw.endsWith(" ") && raw.trim().length > 0);
  return needsSpace ? `${fence} ${raw} ${fence}` : `${fence}${raw}${fence}`;
}

function formatLinkClose(mark: Mark): string {
  const href = typeof mark.attrs.href === "string" ? mark.attrs.href : "";
  const title =
    typeof mark.attrs.title === "string" && mark.attrs.title.length > 0 ? mark.attrs.title : null;
  const formattedHref = /[\s()]/u.test(href) ? `<${href}>` : href;
  if (title !== null) {
    const escapedTitle = title.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"');
    return `](${formattedHref} "${escapedTitle}")`;
  }
  return `](${formattedHref})`;
}

function openMarkToken(mark: Mark): string {
  switch (mark.type.name) {
    case "strong":
      return "**";
    case "em":
      return "*";
    case "strike":
      return "~~";
    case "link":
      return "[";
    default:
      return "";
  }
}

function closeMarkToken(mark: Mark): string {
  switch (mark.type.name) {
    case "strong":
      return "**";
    case "em":
      return "*";
    case "strike":
      return "~~";
    case "link":
      return formatLinkClose(mark);
    default:
      return "";
  }
}

function escapeTableCellText(text: string): string {
  return text.replace(/\|/gu, "\\|").replace(/\n/gu, "<br>");
}

function escapePlainMarkdownInline(text: string, atLineStart: boolean): string {
  let escaped = text.replace(/([\\`*_~[\]<])/gu, "\\$1");
  if (atLineStart) {
    escaped = escaped
      .replace(/^(#{1,6})(\s|$)/u, "\\$1$2")
      .replace(/^([>+\-*])(\s)/u, "\\$1$2")
      .replace(/^(\d+)\.(\s)/u, "$1\\.$2")
      .replace(/^(-{3,}|_{3,})(\s*)$/u, "\\$1$2");
  }
  return escaped;
}

function serializeInline(parent: PMNode, options: { inTableCell?: boolean } = {}): string {
  const inTableCell = options.inTableCell === true;
  const children: PMNode[] = [];
  parent.forEach((child) => {
    children.push(child);
  });
  if (children.length === 0) return "";

  let out = "";
  let atLineStart = !inTableCell;
  const active: Mark[] = [];

  const closeTo = (targetLen: number) => {
    while (active.length > targetLen) {
      const closing = active.pop()!;
      out += closeMarkToken(closing);
    }
  };

  for (const child of children) {
    if (child.type === richMarkdownSchema.nodes.hard_break) {
      closeTo(0);
      out += inTableCell ? "<br>" : "  \n";
      atLineStart = !inTableCell;
      continue;
    }

    if (!child.isText) continue;
    const rawText = child.text ?? "";
    if (rawText.length === 0) continue;

    const sorted = sortMarks(child.marks);
    const hasCode = sorted.some((m) => m.type === richMarkdownSchema.marks.code);
    const isRawMarkdown = sorted.some((m) => m.type === richMarkdownSchema.marks.raw_markdown);
    const nonCodeMarks = sorted.filter(
      (m) =>
        m.type !== richMarkdownSchema.marks.code &&
        m.type !== richMarkdownSchema.marks.raw_markdown,
    );

    let common = 0;
    while (
      common < active.length &&
      common < nonCodeMarks.length &&
      marksEqual(active[common]!, nonCodeMarks[common]!)
    ) {
      common += 1;
    }

    closeTo(common);
    for (let i = common; i < nonCodeMarks.length; i += 1) {
      const opening = nonCodeMarks[i]!;
      out += openMarkToken(opening);
      active.push(opening);
      atLineStart = false;
    }

    if (hasCode) {
      const codeBody = inTableCell ? escapeTableCellText(rawText) : rawText;
      out += formatCodeSpan(codeBody);
    } else if (isRawMarkdown) {
      out += inTableCell ? escapeTableCellText(rawText) : rawText;
    } else {
      const escaped = escapePlainMarkdownInline(rawText, atLineStart && active.length === 0);
      out += inTableCell ? escapeTableCellText(escaped) : escaped;
    }
    atLineStart = false;
  }

  closeTo(0);
  return out;
}

function chooseCodeFence(codeText: string): string {
  const matches = codeText.match(/`{3,}/gu);
  const longest = matches ? Math.max(...matches.map((m) => m.length)) : 0;
  return "`".repeat(Math.max(3, longest + 1));
}

function indentLines(text: string, prefix: string, continuationPrefix: string): string {
  const lines = text.split("\n");
  return lines
    .map((line, idx) => {
      if (idx === 0) return `${prefix}${line}`;
      return line.length === 0 ? "" : `${continuationPrefix}${line}`;
    })
    .join("\n");
}

function formatAlignDelimiter(align: TableCellAlign): string {
  switch (align) {
    case "left":
      return ":---";
    case "center":
      return ":---:";
    case "right":
      return "---:";
    default:
      return "---";
  }
}

function serializeTable(node: PMNode): string {
  const rows: { cells: string[]; aligns: TableCellAlign[] }[] = [];
  node.forEach((rowNode) => {
    const cells: string[] = [];
    const aligns: TableCellAlign[] = [];
    rowNode.forEach((cellNode) => {
      cells.push(serializeInline(cellNode, { inTableCell: true }).trim());
      aligns.push((cellNode.attrs.align as TableCellAlign) ?? null);
    });
    rows.push({ cells, aligns });
  });

  if (rows.length === 0) return "";
  const colCount = Math.max(1, ...rows.map((r) => r.cells.length));
  const normalizeRow = (cells: string[]): string[] => {
    const padded = [...cells];
    while (padded.length < colCount) padded.push("");
    return padded;
  };

  const headerRow = rows[0]!;
  const headerCells = normalizeRow(headerRow.cells);
  const separatorCells: string[] = [];
  for (let i = 0; i < colCount; i += 1) {
    separatorCells.push(formatAlignDelimiter(headerRow.aligns[i] ?? null));
  }

  const lines = [`| ${headerCells.join(" | ")} |`, `| ${separatorCells.join(" | ")} |`];

  for (let r = 1; r < rows.length; r += 1) {
    const bodyCells = normalizeRow(rows[r]!.cells);
    lines.push(`| ${bodyCells.join(" | ")} |`);
  }

  return lines.join("\n");
}

function serializeListItem(item: PMNode, marker: string): string {
  const checked = item.attrs.checked as boolean | null;
  const taskPrefix = checked === true ? "[x] " : checked === false ? "[ ] " : "";
  const fullPrefix = `${marker}${taskPrefix}`;
  const contIndent = " ".repeat(marker.length);

  const childBlocks: PMNode[] = [];
  item.forEach((child) => {
    childBlocks.push(child);
  });

  if (childBlocks.length === 0) return fullPrefix.trimEnd();

  const parts: string[] = [];
  for (let i = 0; i < childBlocks.length; i += 1) {
    const child = childBlocks[i]!;
    const rendered = serializeBlock(child);
    if (i === 0) {
      parts.push(indentLines(rendered, fullPrefix, contIndent));
    } else {
      const isNestedList =
        child.type === richMarkdownSchema.nodes.bullet_list ||
        child.type === richMarkdownSchema.nodes.ordered_list;
      const indented = rendered
        .split("\n")
        .map((line) => (line.length === 0 ? "" : `${contIndent}${line}`))
        .join("\n");
      parts.push(isNestedList ? `\n${indented}` : `\n\n${indented}`);
    }
  }
  return parts.join("");
}

function serializeBlock(node: PMNode): string {
  switch (node.type.name) {
    case "paragraph":
      return serializeInline(node);

    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs.level) || 1));
      const text = serializeInline(node);
      return text.length > 0 ? `${"#".repeat(level)} ${text}` : "#".repeat(level);
    }

    case "blockquote": {
      const inner: string[] = [];
      node.forEach((child) => {
        inner.push(serializeBlock(child));
      });
      return inner
        .join("\n\n")
        .split("\n")
        .map((line) => (line.length > 0 ? `> ${line}` : ">"))
        .join("\n");
    }

    case "code_block": {
      const params = typeof node.attrs.params === "string" ? node.attrs.params.trim() : "";
      const text = node.textContent;
      const fence = chooseCodeFence(text);
      if (text.length === 0) {
        return `${fence}${params}\n${fence}`;
      }
      return `${fence}${params}\n${text}\n${fence}`;
    }

    case "horizontal_rule":
      return "---";

    case "bullet_list": {
      const items: string[] = [];
      let isLoose = false;
      node.forEach((item) => {
        if (item.childCount > 1) {
          let hasNonListExtra = false;
          for (let i = 1; i < item.childCount; i += 1) {
            const childName = item.child(i).type.name;
            if (childName !== "bullet_list" && childName !== "ordered_list") {
              hasNonListExtra = true;
            }
          }
          if (hasNonListExtra) isLoose = true;
        }
        items.push(serializeListItem(item, "- "));
      });
      return items.join(isLoose ? "\n\n" : "\n");
    }

    case "ordered_list": {
      const start = Number(node.attrs.order) || 1;
      const items: string[] = [];
      let idx = 0;
      let isLoose = false;
      node.forEach((item) => {
        if (item.childCount > 1) {
          let hasNonListExtra = false;
          for (let i = 1; i < item.childCount; i += 1) {
            const childName = item.child(i).type.name;
            if (childName !== "bullet_list" && childName !== "ordered_list") {
              hasNonListExtra = true;
            }
          }
          if (hasNonListExtra) isLoose = true;
        }
        items.push(serializeListItem(item, `${start + idx}. `));
        idx += 1;
      });
      return items.join(isLoose ? "\n\n" : "\n");
    }

    case "table":
      return serializeTable(node);

    default:
      return node.textContent;
  }
}

/** Serializes a ProseMirror rich document back into clean GFM Markdown. */
export function serializeRichDocToMarkdown(doc: PMNode): string {
  if (
    doc.childCount === 0 ||
    (doc.childCount === 1 &&
      doc.firstChild?.type === richMarkdownSchema.nodes.paragraph &&
      doc.firstChild.content.size === 0)
  ) {
    return "";
  }

  const blocks: string[] = [];
  doc.forEach((child) => {
    blocks.push(serializeBlock(child));
  });
  return blocks.join("\n\n");
}
