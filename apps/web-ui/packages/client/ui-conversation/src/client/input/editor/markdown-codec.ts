import { skillReferences } from "@codexhost/shared-contracts/skill-reference";
import type { Nodes, PhrasingContent, RootContent } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import {
  Fragment,
  type Mark,
  type Node as PMNode,
  type Schema,
  type Slice,
} from "prosemirror-model";
import type { Occurrence } from "../../contract/draft-editor.ts";
import { hasRichMarkdown } from "./schema.ts";

const REFERENCE_PLACEHOLDER_RE = /[\uE100-\uE11D\uFFFC]/gu;

/** Conservative paste trigger, not a second Markdown parser. */
export function looksLikeMarkdown(text: string): boolean {
  const multiline = text.includes("\n");
  const blockRe = multiline
    ? /^ {0,3}(?:#{1,6}\s|`{3,}|~{3,}|>\s|(?:[-*+]|\d+\.)\s|(?:-{3,}|\*{3,}|_{3,})[ \t]*$)/mu
    : /^(?:#{1,6}\s|`{3,}|~{3,}|>\s|(?:[-*+]|\d+\.)\s|(?:-{3,}|\*{3,}|_{3,})[ \t]*$)/u;
  return (
    blockRe.test(text) || /\*\*[^*\n]+\*\*|~~[^~\n]+~~|`[^`\n]+`|\[[^\]\n]+\]\([^)]*\)/u.test(text)
  );
}

function continuationPrefix(prefix: string): string {
  let out = "";
  let rest = prefix;
  while (rest) {
    const quote = /^( *)(> ?)/u.exec(rest);
    if (quote) {
      out += quote[0];
      rest = rest.slice(quote[0].length);
      continue;
    }
    const list = /^( *)(?:[-*+]|\d{1,9}[.)]) /u.exec(rest);
    if (list) {
      out += " ".repeat(list[0].length);
      rest = rest.slice(list[0].length);
      continue;
    }
    break;
  }
  return out + rest;
}

export function parseMarkdownToDoc(schema: Schema, markdown: string): PMNode {
  const source = markdown.replace(REFERENCE_PLACEHOLDER_RE, "").replace(/\r\n?/gu, "\n");
  const root = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });

  function text(value: string, marks: readonly Mark[] = []): PMNode[] {
    const clean = value.replace(REFERENCE_PLACEHOLDER_RE, "");
    return clean ? [schema.text(clean, marks)] : [];
  }

  // Keep the source spelling of unsupported constructs, including URLs and HTML tags.
  // Continuation lines inside a blockquote/list retain that container's prefix in
  // the source span; strip it so serialization re-applies the prefix exactly once.
  function literal(node: Nodes): string {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start == null || end == null) return "";
    const raw = source.slice(start, end);
    if (!raw.includes("\n")) return raw;
    const lineStart = source.lastIndexOf("\n", start - 1) + 1;
    const continuation = continuationPrefix(source.slice(lineStart, start));
    if (!continuation) return raw;
    return raw
      .split("\n")
      .map((line, index) =>
        index > 0 && line.startsWith(continuation) ? line.slice(continuation.length) : line,
      )
      .join("\n");
  }

  function inline(nodes: PhrasingContent[], marks: readonly Mark[] = []): PMNode[] {
    return nodes.flatMap((node): PMNode[] => {
      switch (node.type) {
        case "text":
          return text(node.value, marks);
        case "break":
          return [schema.node("hard_break", null, undefined, marks)];
        case "inlineCode":
          // Code excludes other marks. Retain the literal delimiters inside a
          // formatted run so an enclosing link keeps its complete label and URL.
          return marks.length
            ? text(literal(node), marks)
            : text(node.value, [schema.mark("code")]);
        case "strong":
        case "emphasis":
        case "delete":
        case "link": {
          if (node.type === "link") {
            const raw = literal(node);
            const matches = raw.startsWith("[$") ? skillReferences(raw) : [];
            if (matches.length === 1 && matches[0]!.text === raw) {
              return text(raw, marks);
            }
          }
          const mark =
            node.type === "link"
              ? schema.mark("link", { href: node.url, title: node.title ?? null })
              : schema.mark(
                  node.type === "emphasis" ? "em" : node.type === "delete" ? "strike" : "strong",
                );
          return inline(node.children, mark.addToSet(marks));
        }
        default:
          return text(literal(node), marks);
      }
    });
  }

  function blocks(nodes: RootContent[]): PMNode[] {
    return nodes.length ? nodes.map(block) : [schema.node("paragraph")];
  }

  function block(node: RootContent): PMNode {
    switch (node.type) {
      case "paragraph":
        return schema.node("paragraph", null, inline(node.children));
      case "heading":
        return schema.node("heading", { level: node.depth }, inline(node.children));
      case "blockquote":
        return schema.node("blockquote", null, blocks(node.children));
      case "thematicBreak":
        return schema.node("horizontal_rule");
      case "code":
        return schema.node(
          "code_block",
          { language: [node.lang, node.meta].filter(Boolean).join(" ") },
          text(node.value),
        );
      case "list":
        return schema.node(
          node.ordered ? "ordered_list" : "bullet_list",
          node.ordered ? { order: node.start ?? 1 } : null,
          node.children.map(block),
        );
      case "listItem": {
        const content = blocks(node.children);
        if (content[0]!.type.name !== "paragraph") content.unshift(schema.node("paragraph"));
        if (node.checked != null) {
          content[0] = schema.node("paragraph", null, [
            schema.text(node.checked ? "[x] " : "[ ] "),
            ...content[0]!.content.content,
          ]);
        }
        return schema.node("list_item", null, content);
      }
      default:
        return schema.node("paragraph", null, text(literal(node)));
    }
  }

  return schema.node("doc", null, blocks(root.children));
}

export function codeFenceFor(value: string, minimum: number): string {
  let size = minimum;
  for (const match of value.matchAll(/`+/gu)) size = Math.max(size, match[0].length + 1);
  return "`".repeat(size);
}

export function inlineCodeSpan(value: string): string {
  const fence = codeFenceFor(value, 1);
  const pad = /^`|`$/u.test(value) || (/^ .* $/u.test(value) && value.trim()) ? " " : "";
  return fence + pad + value + pad + fence;
}

function delimiter(mark: Mark, closing: boolean): string {
  switch (mark.type.name) {
    case "strong":
      return "**";
    case "em":
      return "*";
    case "strike":
      return "~~";
    case "link": {
      if (!closing) return "[";
      const { href, title } = mark.attrs;
      const destination = /[\s()]/u.test(href) ? `<${href.replace(/[\\<>]/gu, "\\$&")}>` : href;
      return `](${destination}${title == null ? "" : ` "${title.replace(/[\\"]/gu, "\\$&")}"`})`;
    }
    default:
      return "";
  }
}

type InlineToken =
  | { readonly kind: "open"; readonly mark: Mark }
  | { readonly kind: "close"; readonly mark: Mark }
  | { readonly kind: "text"; text: string }
  | { readonly kind: "atom"; readonly text: string; readonly chip?: Omit<Occurrence, "offset"> };

function isEmphasisMark(mark: Mark): boolean {
  return mark.type.name === "strong" || mark.type.name === "em";
}

function hoistEmphasisWhitespace(tokens: InlineToken[]): InlineToken[] {
  const out: InlineToken[] = [];
  for (const token of tokens) {
    const prev = out.at(-1);
    if (token.kind === "text" && prev?.kind === "text") {
      prev.text += token.text;
    } else {
      out.push(token);
    }
  }

  for (let i = 0; i < out.length; i++) {
    const token = out[i]!;
    if (token.kind !== "text") continue;
    let firstOpen = i;
    while (firstOpen > 0) {
      const before = out[firstOpen - 1]!;
      if (before.kind === "open" && isEmphasisMark(before.mark)) firstOpen--;
      else break;
    }
    if (firstOpen === i) continue;
    const match = /^\s+/u.exec(token.text);
    if (!match) continue;
    const lead = match[0];
    token.text = token.text.slice(lead.length);
    out.splice(firstOpen, 0, { kind: "text", text: lead });
    i++;
    if (token.text === "") {
      out.splice(i, 1);
      i--;
    }
  }

  for (let i = 0; i < out.length; i++) {
    const token = out[i]!;
    if (token.kind !== "text") continue;
    let lastClose = i;
    while (lastClose + 1 < out.length) {
      const after = out[lastClose + 1]!;
      if (after.kind === "close" && isEmphasisMark(after.mark)) lastClose++;
      else break;
    }
    if (lastClose === i) continue;
    const match = /\s+$/u.exec(token.text);
    if (!match) continue;
    const trail = match[0];
    token.text = token.text.slice(0, -trail.length);
    out.splice(lastClose + 1, 0, { kind: "text", text: trail });
    if (token.text === "") {
      out.splice(i, 1);
      i--;
    }
  }

  let removed = true;
  while (removed) {
    removed = false;
    for (let i = 0; i + 1 < out.length; i++) {
      const a = out[i]!;
      const b = out[i + 1]!;
      if (a.kind === "open" && b.kind === "close" && isEmphasisMark(a.mark) && a.mark.eq(b.mark)) {
        out.splice(i, 2);
        removed = true;
        i = Math.max(-1, i - 2);
      }
    }
  }
  return out;
}

/**
 * Serialize a rich ProseMirror document back into Markdown text while recording
 * exact UTF-16 offsets of every reference chip in the resulting string.
 * Ordinary text runs are kept verbatim (never backslash-escaped) so paths, globs,
 * and flags typed alongside pasted Markdown reach the agent intact.
 */
export function serializeDocToMarkdown(doc: PMNode): {
  readonly text: string;
  readonly occurrences: readonly Occurrence[];
} {
  let text = "";
  const occurrences: Occurrence[] = [];

  function inline(parent: PMNode, prefix: string) {
    const tokens: InlineToken[] = [];
    let active: readonly Mark[] = [];
    function transition(next: readonly Mark[]) {
      let shared = 0;
      while (shared < active.length && shared < next.length && active[shared]!.eq(next[shared]!)) {
        shared++;
      }
      for (let i = active.length - 1; i >= shared; i--) {
        tokens.push({ kind: "close", mark: active[i]! });
      }
      for (let i = shared; i < next.length; i++) {
        tokens.push({ kind: "open", mark: next[i]! });
      }
      active = next;
    }
    let chipCount = 0;
    parent.forEach((node) => {
      transition(node.marks);
      if (node.type.name === "reference_chip") {
        const { occurrenceId, source, ref, label, clipboardText, appearance, invalid } = node.attrs;
        chipCount += 1;
        tokens.push({
          kind: "atom",
          text: clipboardText,
          chip: {
            occurrenceId: occurrenceId ?? -(occurrences.length + chipCount),
            source,
            ref,
            label,
            clipboardText,
            length: clipboardText.length,
            ...(appearance == null ? {} : { appearance }),
            ...(invalid ? { invalid: true } : {}),
          },
        });
      } else if (node.type.name === "hard_break") {
        tokens.push({ kind: "atom", text: `  \n${prefix}` });
      } else if (node.marks.some((mark) => mark.type.name === "code")) {
        tokens.push({ kind: "atom", text: inlineCodeSpan(node.textContent) });
      } else {
        const inLink = node.marks.some((mark) => mark.type.name === "link");
        const content = inLink ? node.textContent.replace(/[\\[\]]/gu, "\\$&") : node.textContent;
        tokens.push({ kind: "text", text: content });
      }
    });
    transition([]);

    for (const token of hoistEmphasisWhitespace(tokens)) {
      if (token.kind === "open") {
        text += delimiter(token.mark, false);
      } else if (token.kind === "close") {
        text += delimiter(token.mark, true);
      } else if (token.kind === "text") {
        text += token.text.split("\n").join(`\n${prefix}`);
      } else {
        if (token.chip) occurrences.push({ ...token.chip, offset: text.length });
        text += token.text;
      }
    }
  }

  function blocks(parent: PMNode, prefix: string) {
    parent.forEach((node, _, index) => {
      if (index) {
        const nestedList = parent.type.name === "list_item" && node.type.name.endsWith("_list");
        text += nestedList ? `\n${prefix}` : `\n${prefix.trimEnd()}\n${prefix}`;
      }
      switch (node.type.name) {
        case "heading":
          text += "#".repeat(node.attrs.level) + " ";
          inline(node, prefix);
          break;
        case "paragraph":
          inline(node, prefix);
          break;
        case "horizontal_rule":
          text += "---";
          break;
        case "code_block": {
          const fence = codeFenceFor(node.textContent, 3);
          text += fence + node.attrs.language + "\n" + prefix;
          if (node.textContent) {
            text += node.textContent.split("\n").join(`\n${prefix}`) + "\n" + prefix;
          }
          text += fence;
          break;
        }
        case "blockquote":
          text += "> ";
          blocks(node, prefix + "> ");
          break;
        case "bullet_list":
        case "ordered_list":
          node.forEach((item, _, i) => {
            if (i) text += `\n${prefix}`;
            const marker = node.type.name === "ordered_list" ? `${node.attrs.order + i}. ` : "- ";
            text += marker;
            blocks(item, prefix + " ".repeat(marker.length));
          });
          break;
      }
    });
  }

  blocks(doc, "");
  return { text, occurrences };
}

/** Serialize a copied selection slice to Markdown when it carries rich formatting, or plain text otherwise. */
export function serializeSliceToText(schema: Schema, slice: Slice): string {
  const { content } = slice;
  if (content.childCount === 0) return "";
  try {
    const first = content.firstChild;
    let nodes = content;
    if (!first?.isInline && (slice.openStart > 0 || slice.openEnd > 0)) {
      const children: PMNode[] = [];
      content.forEach((child, offset) => {
        const openStart = offset === 0 && slice.openStart > 0;
        const openEnd = offset + child.nodeSize === content.size && slice.openEnd > 0;
        const openEdge = openStart || openEnd;
        children.push(
          openEdge && (child.type.name === "heading" || child.type.name === "code_block")
            ? schema.node("paragraph", null, child.content)
            : child,
        );
      });
      nodes = Fragment.fromArray(children);
    }
    const candidate = first?.isInline
      ? schema.node("doc", null, [schema.node("paragraph", null, nodes)])
      : schema.node("doc", null, nodes);
    candidate.check();
    if (hasRichMarkdown(candidate)) {
      return serializeDocToMarkdown(candidate).text;
    }
  } catch {
    // Partial structural slices (e.g. raw list_items without parent list) fall back to plain text.
  }
  return content.textBetween(0, content.size, "\n");
}
