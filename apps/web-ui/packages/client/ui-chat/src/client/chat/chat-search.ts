import {
  extractMarkdownSearchText,
  projectUserPlainText,
} from "@deepseek-ai/dsh-client-ui-primitives";
import {
  parseAnnotatedMessage,
  parseGroupContextMessage,
  parseThreadWatchNotice,
  splitAnnotatedMessage,
  splitGroupMentionSegments,
} from "@codexhost/shared-contracts";
import type { ChatNode } from "../contract/chat-nodes.ts";
import type { ChatSnapshot } from "../contract/snapshot.ts";
import { userBubbleText } from "./user-bubble-text.ts";

export interface ChatSearchMatch {
  readonly nodeKey: string;
  readonly turn: number;
  readonly ordinal: number;
}

export function searchExpression(query: string): RegExp {
  let escaped = "";
  for (const character of query) {
    if ("\\^$.*+?()[]{}|".includes(character)) {
      escaped += "\\";
    }
    escaped += character;
  }
  return new RegExp(escaped, "giu");
}

export function normalizeSearchText(text: string): string {
  return text.replace(/\s+/gu, " ").trim();
}

const messageTextCache = new WeakMap<ChatNode, string>();

function messageText(node: ChatNode): string {
  const cached = messageTextCache.get(node);
  if (cached !== undefined) {
    return cached;
  }
  let text = "";
  if (node.kind === "user" || node.kind === "steering") {
    const raw = node.data.content
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("");
    const notice = parseThreadWatchNotice(raw);
    const group = notice ? null : parseGroupContextMessage(raw);
    const reply = userBubbleText(raw);
    if (notice) {
      text = "";
    } else if (group) {
      text = group.messages
        .map((entry) => {
          const split = splitAnnotatedMessage(entry.content);
          const parsed = parseAnnotatedMessage(entry.content);
          const body =
            split.annotations.length > 0
              ? split.body.trim()
              : parsed.annotations.length > 0
                ? parsed.body
                : entry.content;
          return splitGroupMentionSegments(body)
            .map((segment) => (segment.kind === "mention" ? `@${segment.label}` : segment.text))
            .join("");
        })
        .join(" ");
    } else if (reply.replies) {
      text = reply.copyText;
    } else {
      const body = node.data.content
        .flatMap((part) => (part.type === "text" ? [parseAnnotatedMessage(part.text).body] : []))
        .join("");
      text = projectUserPlainText(body, node.data.referenceLabels, node.data.skillNames);
    }
  } else if (node.kind === "assistant-step") {
    text = node.data.blocks
      .flatMap((block) =>
        block.kind === "text"
          ? [extractMarkdownSearchText(block.text, node.data.status === "running")]
          : [],
      )
      .join(" ");
  }
  const normalized = normalizeSearchText(text);
  messageTextCache.set(node, normalized);
  return normalized;
}

/** Visible message prose only; tools, reasoning, and renderer controls have no search hits. */
export function searchChatMessages(
  snapshot: ChatSnapshot | null,
  query: string,
): readonly ChatSearchMatch[] {
  const term = normalizeSearchText(query);
  if (snapshot === null || term === "") {
    return [];
  }
  const expression = searchExpression(term);
  const matches: ChatSearchMatch[] = [];
  for (const key of snapshot.order) {
    const node = snapshot.nodes.get(key) as ChatNode | undefined;
    if (node === undefined || node.visibility === "hidden") {
      continue;
    }
    const location = node.location;
    if (location.kind !== "turn" && location.kind !== "step") {
      continue;
    }
    expression.lastIndex = 0;
    let ordinal = 0;
    const normalized = messageText(node);
    while (expression.exec(normalized) !== null) {
      matches.push({ nodeKey: key, turn: location.turn.turn, ordinal });
      ordinal += 1;
    }
  }
  return matches;
}

interface TextPosition {
  readonly node: Text;
  readonly offset: number;
}

/** Build DOM ranges without replacing React-owned text or Markdown nodes. */
export function searchMessageRanges(row: HTMLElement, query: string): readonly Range[] {
  const positions: TextPosition[] = [];
  let text = "";
  const append = (character: string, node: Text, offset: number): void => {
    const whitespace = /\s/u.test(character);
    if (whitespace && (text === "" || text.endsWith(" "))) {
      return;
    }
    text += whitespace ? " " : character;
    positions.push({ node, offset });
  };
  for (const content of row.querySelectorAll<HTMLElement>("[data-chat-search-text]")) {
    const walker = document.createTreeWalker(
      content,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
      {
        acceptNode: (node) => {
          if (
            node instanceof Element &&
            node.matches(
              'svg, .katex-mathml, [aria-hidden="true"]:not(.katex-html), ' +
                "[data-code-block-banner], [data-code-block-controls], " +
                "[data-chat-search-ignore], button:not(code button):not([data-ref-chip]), summary",
            )
          ) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      },
    );
    let previousBlock: Element | null = null;
    let lineBreak = false;
    while (walker.nextNode()) {
      if (walker.currentNode instanceof Element) {
        if (walker.currentNode.tagName === "BR") {
          lineBreak = true;
        }
        continue;
      }
      const node = walker.currentNode as Text;
      const parent = node.parentElement;
      if (parent === null || node.length === 0) {
        continue;
      }
      const block = parent.closest(
        "p, pre, li, th, td, h1, h2, h3, h4, h5, h6, blockquote, [data-chat-search-block]",
      );
      if (text !== "" && (lineBreak || block !== previousBlock)) {
        append(" ", node, 0);
      }
      lineBreak = false;
      previousBlock = block;
      for (let offset = 0; offset < node.length; offset += 1) {
        append(node.data[offset]!, node, offset);
      }
    }
    const last = positions.at(-1);
    if (last !== undefined) {
      append(" ", last.node, last.offset);
    }
  }
  const expression = searchExpression(normalizeSearchText(query));
  const ranges: Range[] = [];
  if (normalizeSearchText(query) === "") {
    return ranges;
  }
  let match: RegExpExecArray | null;
  while ((match = expression.exec(text)) !== null) {
    const start = positions[match.index];
    const end = positions[match.index + match[0].length - 1];
    if (start === undefined || end === undefined) {
      continue;
    }
    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, Math.min(end.node.length, end.offset + 1));
    ranges.push(range);
  }
  return ranges;
}

/** Route global find keys to the conversation containing focus, or the visible main chat. */
export function searchShortcutOwner(target: EventTarget | null): Element | null {
  const element = target instanceof Element ? target : document.activeElement;
  if (
    element?.closest('[role="dialog"], dialog, [role="menu"], [role="listbox"], .xterm, [inert]')
  ) {
    return null;
  }
  const focused =
    element?.closest("[data-chat-search-owner]") ??
    element?.closest("[data-conversation-content]")?.querySelector("[data-chat-search-owner]");
  if (focused !== null && focused !== undefined) {
    return focused.getClientRects().length > 0 ? focused : null;
  }
  if (element?.closest("[data-sidebar-right-panel]")) {
    return null;
  }
  return (
    Array.from(document.querySelectorAll("[data-chat-search-owner]")).find(
      (owner) => owner.getClientRects().length > 0,
    ) ?? null
  );
}

/** Reveal existing disclosures before computing occurrence ordinals from their full text. */
export function revealSearchRow(row: HTMLElement): boolean {
  let revealing = false;
  const group = row.querySelector<HTMLElement>('[data-group-context-closed="true"]');
  if (group) {
    group.dispatchEvent(new Event("codexhost:search-reveal"));
    revealing = true;
  }
  for (let parent: HTMLElement | null = row; parent !== null; parent = parent.parentElement) {
    if (parent.hasAttribute("hidden")) {
      parent.dispatchEvent(new Event("beforematch"));
      revealing = true;
    }
  }
  for (const content of row.querySelectorAll<HTMLElement>("[data-chat-search-text]")) {
    if (content.closest('[data-user-bubble-collapsed="true"]')) {
      content.dispatchEvent(new Event("codexhost:search-reveal", { bubbles: true }));
      revealing = true;
    }
    for (const details of content.querySelectorAll("details:not([open])")) {
      (details as HTMLDetailsElement).open = true;
      revealing = true;
    }
    for (const toggle of content.querySelectorAll<HTMLButtonElement>(
      '[data-code-folded="true"] [data-code-fold-toggle]',
    )) {
      toggle.click();
      revealing = true;
    }
  }
  return revealing;
}

/** Reveal a Range through every nested scrollport, from code/process bodies to the chat. */
export function scrollSearchRange(range: Range, boundary: Element | null): void {
  for (
    let parent = range.startContainer.parentElement;
    parent !== null;
    parent = parent.parentElement
  ) {
    const style = getComputedStyle(parent);
    const rect = range.getBoundingClientRect();
    const port = parent.getBoundingClientRect();
    if (/^(auto|scroll|hidden)$/.test(style.overflowY) && parent.clientHeight > 0) {
      parent.scrollTop +=
        rect.top -
        port.top -
        parent.clientTop -
        Math.max(0, (parent.clientHeight - rect.height) / 2);
    }
    if (/^(auto|scroll|hidden)$/.test(style.overflowX) && parent.clientWidth > 0) {
      parent.scrollLeft +=
        rect.left -
        port.left -
        parent.clientLeft -
        Math.max(0, (parent.clientWidth - rect.width) / 2);
    }
    if (parent === boundary) {
      break;
    }
  }
}
