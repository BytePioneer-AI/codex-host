import { Schema, type MarkSpec, type Node as PMNode, type NodeSpec } from "prosemirror-model";

const SAFE_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:"]);

function isSafeHref(href: string): boolean {
  try {
    const url = new URL(href, "https://localhost/");
    return SAFE_LINK_PROTOCOLS.has(url.protocol);
  } catch {
    return false;
  }
}

export const COMPOSER_MARKDOWN_NODES = {
  doc: { content: "block+" },
  paragraph: {
    group: "block",
    content: "inline*",
    parseDOM: [{ tag: "p" }],
    toDOM: () => ["p", 0],
  },
  heading: {
    group: "block",
    content: "inline*",
    defining: true,
    attrs: {
      level: {
        default: 1,
        validate(level: number) {
          if (!Number.isInteger(level) || level < 1 || level > 6) {
            throw new RangeError("Invalid heading level");
          }
        },
      },
    },
    parseDOM: [1, 2, 3, 4, 5, 6].map((level) => ({ tag: `h${level}`, attrs: { level } })),
    toDOM: (node) => [`h${node.attrs.level}`, 0],
  },
  blockquote: {
    group: "block",
    content: "block+",
    defining: true,
    parseDOM: [{ tag: "blockquote" }],
    toDOM: () => ["blockquote", 0],
  },
  code_block: {
    group: "block",
    content: "text*",
    marks: "",
    code: true,
    defining: true,
    attrs: { language: { default: "", validate: "string" } },
    parseDOM: [
      {
        tag: "pre",
        preserveWhitespace: "full",
        getAttrs: (dom) => ({
          language: dom.querySelector("code")?.className.match(/\blanguage-(\S+)/u)?.[1] ?? "",
        }),
      },
    ],
    toDOM: ({ attrs }) => [
      "pre",
      ["code", attrs.language ? { class: `language-${attrs.language}` } : {}, 0],
    ],
  },
  bullet_list: {
    group: "block",
    content: "list_item+",
    parseDOM: [{ tag: "ul" }],
    toDOM: () => ["ul", 0],
  },
  ordered_list: {
    group: "block",
    content: "list_item+",
    attrs: { order: { default: 1, validate: "number" } },
    parseDOM: [{ tag: "ol", getAttrs: (dom) => ({ order: (dom as HTMLOListElement).start || 1 }) }],
    toDOM: ({ attrs }) => ["ol", attrs.order === 1 ? {} : { start: attrs.order }, 0],
  },
  list_item: {
    content: "paragraph block*",
    defining: true,
    parseDOM: [{ tag: "li" }],
    toDOM: () => ["li", 0],
  },
  horizontal_rule: {
    group: "block",
    atom: true,
    parseDOM: [{ tag: "hr" }],
    toDOM: () => ["hr"],
  },
  text: { group: "inline" },
  hard_break: {
    group: "inline",
    inline: true,
    selectable: false,
    linebreakReplacement: true,
    parseDOM: [{ tag: "br" }],
    toDOM: () => ["br"],
    leafText: () => "\n",
  },
  reference_chip: {
    group: "inline",
    inline: true,
    atom: true,
    selectable: false,
    attrs: {
      occurrenceId: { default: null, validate: "number|null" },
      source: { validate: "string" },
      ref: { validate: "string" },
      label: { validate: "string" },
      appearance: {
        default: null,
        validate(value: unknown) {
          if (
            value !== null &&
            value !== undefined &&
            value !== "session" &&
            value !== "file" &&
            value !== "folder" &&
            value !== "skill"
          ) {
            throw new RangeError("Invalid reference appearance");
          }
        },
      },
      clipboardText: { validate: "string" },
      invalid: { default: false, validate: "boolean" },
    },
    leafText: (node) => node.attrs.clipboardText,
    toDOM: (node) => ["span", node.attrs.clipboardText],
  },
} satisfies Record<string, NodeSpec>;

export const COMPOSER_MARKDOWN_MARKS = {
  link: {
    attrs: { href: { validate: "string" }, title: { default: null, validate: "string|null" } },
    inclusive: false,
    parseDOM: [
      {
        tag: "a[href]",
        getAttrs: (dom) => ({
          href: dom.getAttribute("href") ?? "",
          title: dom.getAttribute("title"),
        }),
      },
    ],
    toDOM: ({ attrs }) => [
      "a",
      { href: isSafeHref(attrs.href) ? attrs.href : null, title: attrs.title },
      0,
    ],
  },
  strong: { parseDOM: [{ tag: "strong" }, { tag: "b" }], toDOM: () => ["strong", 0] },
  em: { parseDOM: [{ tag: "em" }, { tag: "i" }], toDOM: () => ["em", 0] },
  strike: { parseDOM: [{ tag: "s" }, { tag: "del" }], toDOM: () => ["s", 0] },
  code: { code: true, excludes: "_", parseDOM: [{ tag: "code" }], toDOM: () => ["code", 0] },
} satisfies Record<string, MarkSpec>;

export const composerSchema = new Schema({
  nodes: COMPOSER_MARKDOWN_NODES,
  marks: COMPOSER_MARKDOWN_MARKS,
});

/** Whether a document contains any Markdown block node or inline mark beyond plain text and chips. */
export function hasRichMarkdown(doc: PMNode): boolean {
  let rich = false;
  doc.descendants((node) => {
    if (rich) return false;
    if (node.isBlock && node.type.name !== "paragraph") {
      rich = true;
      return false;
    }
    if (node.marks.length > 0) {
      rich = true;
      return false;
    }
    return true;
  });
  return rich;
}
