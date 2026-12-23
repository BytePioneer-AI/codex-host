/**
 * 会话内搜索核心模块：
 * 1. 模型层检索（扫描当前会话已加载的全部轮次、折叠过程组、推理正文及工具摘要/参数），
 *    不受虚拟滚动卸载和整轮/步骤折叠影响；
 * 2. DOM 文本节点 Range 映射与 CSS Custom Highlight 双级高亮同步（零 DOM 侵入，支持分屏）；
 * 3. 双层滚动居中（兼容限高过程组内滚动条与外层主会话滚动条）。
 */
import type {
  ConversationGroupedView,
  GroupKey,
  RenderEntry,
  ToolArgs,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatNode } from "../contract/chat-nodes.ts";
import { isRunningTool } from "../contract/chat-nodes.ts";
import type { ChatNodeStore, ToolCallBlock } from "../contract/snapshot.ts";
import { chatRenderKey } from "./render-entry.ts";
import type { PendingInput } from "./virtual-rows.ts";

/** 单次会话内搜索最大保留命中数，防止极长会话输入单字符时卡顿。 */
export const MAX_CHAT_FIND_MATCHES = 2000;
/** 全部命中的 CSS Custom Highlight 注册名（浅琥珀黄）。 */
export const CHAT_FIND_HIGHLIGHT_ALL = "codexhost-chat-find";
/** 当前激活命中的 CSS Custom Highlight 注册名（高对比暖橙 + 伪加粗）。 */
export const CHAT_FIND_HIGHLIGHT_ACTIVE = "codexhost-chat-find-active";

/** Phase 1 提取工具参数摘要时关注的关键字段，避免读取海量工具输出。 */
const TOOL_SEARCH_ARG_KEYS = [
  "title",
  "description",
  "objective",
  "task",
  "task_name",
  "name",
  "question",
  "questions",
  "prompt",
  "message",
  "command",
  "cmd",
  "queries",
  "query",
  "pattern",
  "url",
  "uri",
  "file_path",
  "path",
  "target",
  "action",
  "status",
] as const;

const TOOL_ARG_PREFIX_LIMIT = 512;

export interface ChatFindMatch {
  /** 当前列表内的稳定唯一标识。 */
  readonly id: string;
  /** 对应虚拟列表行的 key，供 `virtualizer.revealRowByKey` 定位挂载。 */
  readonly rowKey: string;
  /** 该命中所属的渲染轮次号（用于跨分页 `loadThrough` 后的精准定位）。 */
  readonly turn?: number | undefined;
  /** 对应 `ChatNodeSeat` 的 `data-chat-flow-key`（若为 pending 输入则省略）。 */
  readonly flowKey?: string | undefined;
  /** 对应节点 key（供定位或展开用户气泡/推理块）。 */
  readonly nodeKey?: string | undefined;
  /** 若命中位于折叠过程组内，则为该过程组 key。 */
  readonly groupKey?: GroupKey | undefined;
  /** 若命中位于可折叠的已完成轮次过程内，则为需临时展开的轮次号。 */
  readonly turnToExpand?: number | undefined;
  /** 若命中位于 `assistant-step` 的推理块内，则为对应的块序号。 */
  readonly reasoningBlockIndex?: number | undefined;
  /** 若命中位于可能被折叠的长用户气泡内，则为该气泡 key。 */
  readonly bubbleKey?: string | undefined;
  /** 若命中位于具体工具调用行内，则为对应的 callId。 */
  readonly callId?: string | undefined;
  /** 命中在目标 DOM 作用域（单个节点 / 单个推理块 / 单个工具行）内的顺序序号（0-based）。 */
  readonly occurrenceInTarget: number;
}

export interface ChatFindResult {
  readonly matches: readonly ChatFindMatch[];
  readonly truncated: boolean;
}

export interface CollectChatFindMatchesInput {
  readonly entries: readonly RenderEntry[];
  readonly groupedView: ConversationGroupedView<"chat"> | undefined;
  readonly nodeStore: ChatNodeStore;
  readonly pendingInputs?: readonly PendingInput[] | undefined;
  readonly query: string;
  readonly matchCase: boolean;
  readonly limit?: number | undefined;
}

/**
 * 统计 `query` 在 `text` 中非重叠出现的次数，并在达到剩余上限时截断。
 */
export function countTextOccurrences(
  text: string,
  query: string,
  matchCase: boolean,
  remainingLimit: number,
): { readonly count: number; readonly truncated: boolean } {
  if (query.length === 0 || text.length === 0 || remainingLimit <= 0) {
    return { count: 0, truncated: false };
  }
  const haystack = matchCase ? text : text.toLocaleLowerCase();
  const needle = matchCase ? query : query.toLocaleLowerCase();
  if (needle.length === 0) return { count: 0, truncated: false };

  let count = 0;
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, from);
    if (found < 0) break;
    if (count >= remainingLimit) {
      return { count, truncated: true };
    }
    count += 1;
    from = found + needle.length;
  }
  return { count, truncated: false };
}

/**
 * 轻量剥离常见 Markdown 行内标记（粗体、斜体、行内代码、链接语法、标题前缀），
 * 使模型层文本匹配与渲染后的纯文本视图保持一致，不丢失文字顺序。
 */
export function normalizeMarkdownForSearch(raw: string): string {
  if (raw.length === 0) return "";
  return raw
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/`{1,3}([^`\n]+)`{1,3}/gu, "$1")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/__([^_]+)__/gu, "$1")
    .replace(/~~([^~]+)~~/gu, "$1")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gmu, "");
}

/**
 * 判断某个节点是否隶属于可折叠的已完成轮次过程区（即图 3 对应的整轮折叠范围）。
 * 最终回复正文（`answerSteps` 的 `response` 部分）即使轮次折叠也始终可见，无需展开整轮。
 */
function resolveTurnToExpand(
  node: ChatNode,
  nodeKey: string,
  nodeStore: ChatNodeStore,
  groupPart?: string | undefined,
  inProcessGroup = false,
): number | undefined {
  const proc = nodeStore.processSource(nodeKey).getSnapshot();
  if (proc === undefined || proc.alwaysOpen === true || !proc.turnClosed) return undefined;
  if (!inProcessGroup) {
    // 最终回答的正文部分本身处于折叠过程之外，仅其内联推理才随整轮隐藏。
    if (
      groupPart !== "reasoning" &&
      node.kind === "assistant-step" &&
      proc.spec.answerSteps.includes(node.data.step)
    ) {
      return undefined;
    }
    if (node.kind === "user" || node.kind === "steering" || node.kind === "turn-trigger") {
      return undefined;
    }
  }
  return proc.spec.turn;
}

/**
 * 从单个 `ToolArgs` 中提取用于搜索的摘要字段文本，避免读取超大或未加载字段。
 */
function extractToolArgsSummary(args: ToolArgs): string {
  const parts: string[] = [];
  for (const key of TOOL_SEARCH_ARG_KEYS) {
    if (!args.has(key)) continue;
    const prefix = args.textPrefix(key, TOOL_ARG_PREFIX_LIMIT);
    if (typeof prefix === "string" && prefix.trim() !== "") {
      parts.push(prefix.trim());
      continue;
    }
    const raw = args.value(key);
    if (typeof raw === "string" && raw.trim() !== "") {
      parts.push(raw.trim());
    } else if (Array.isArray(raw)) {
      for (const item of raw) {
        if (typeof item === "string" && item.trim() !== "") {
          parts.push(item.trim());
        } else if (item !== null && typeof item === "object") {
          const question = Reflect.get(item, "question");
          if (typeof question === "string" && question.trim() !== "") {
            parts.push(question.trim());
          }
        }
      }
    }
  }
  return parts.join(" ");
}

/**
 * 递归提取工具调用及其嵌套子调用的工具名与关键参数摘要（Phase 1 不展开海量工具结果输出）。
 */
function collectToolCallSummaryEntries(
  block: ToolCallBlock,
  out: Array<{ readonly callId: string; readonly text: string }>,
  seen: Set<string>,
): void {
  if (seen.has(block.callId)) return;
  seen.add(block.callId);
  const name = isRunningTool(block) ? block.name : (block.call?.name ?? block.name);
  const argSummary = extractToolArgsSummary(block.args);
  const combined = argSummary === "" ? name : `${name} ${argSummary}`;
  if (combined.trim() !== "") {
    out.push({ callId: block.callId, text: combined });
  }
  for (const subCall of block.subCalls) {
    collectToolCallSummaryEntries(subCall, out, seen);
  }
}

/**
 * 从用户或 steering 消息内容块中提取纯文本。
 */
function extractUserContentText(content: readonly unknown[]): string {
  const parts: string[] = [];
  for (const block of content) {
    const candidate = block as { type?: unknown; text?: unknown };
    if (candidate.type === "text" && typeof candidate.text === "string") {
      parts.push(candidate.text);
    }
  }
  return parts.join("\n");
}

/**
 * 计算与 `ChatNodeSeat` 一致的 `data-chat-flow-key`，保证后续精确命中 DOM 作用域。
 */
function flowKeyFor(nodeKey: string, groupPart?: string | undefined): string {
  return groupPart === undefined || groupPart === "response"
    ? nodeKey
    : JSON.stringify([nodeKey, groupPart]);
}

/**
 * 在模型层扫描当前会话已加载的全部节点与折叠过程组，返回按阅读顺序排列的命中列表。
 */
export function collectChatFindMatches(input: CollectChatFindMatchesInput): ChatFindResult {
  const {
    entries,
    groupedView,
    nodeStore,
    pendingInputs = [],
    query,
    matchCase,
    limit = MAX_CHAT_FIND_MATCHES,
  } = input;

  if (query.length === 0 || limit <= 0) {
    return { matches: [], truncated: false };
  }

  const matches: ChatFindMatch[] = [];
  let truncated = false;

  const pushOccurrences = (
    text: string,
    template: Omit<ChatFindMatch, "id" | "occurrenceInTarget">,
    baseOccurrence = 0,
  ): boolean => {
    const remaining = limit - matches.length;
    if (remaining <= 0) {
      truncated = true;
      return false;
    }
    const result = countTextOccurrences(text, query, matchCase, remaining);
    for (let idx = 0; idx < result.count; idx += 1) {
      const occurrence = baseOccurrence + idx;
      matches.push({
        ...template,
        occurrenceInTarget: occurrence,
        id: `${template.rowKey}|${template.flowKey ?? ""}|${template.reasoningBlockIndex ?? ""}|${template.callId ?? ""}|${occurrence}`,
      });
    }
    if (result.truncated) {
      truncated = true;
      return false;
    }
    return true;
  };

  const visitNode = (
    nodeKey: string,
    rowKey: string,
    groupPart: string | undefined,
    groupKey: GroupKey | undefined,
    groupTurn: number | undefined,
  ): boolean => {
    const node = nodeStore.get(nodeKey) as ChatNode | undefined;
    if (node === undefined) return true;
    const flowKey = flowKeyFor(nodeKey, groupPart);
    const inGroup = groupKey !== undefined;
    const nodeTurn =
      node.location.kind === "turn" || node.location.kind === "step"
        ? node.location.turn.turn
        : groupTurn;

    if (node.kind === "user" || node.kind === "steering") {
      const text = extractUserContentText(node.data.content);
      return pushOccurrences(text, {
        rowKey,
        ...(nodeTurn === undefined ? {} : { turn: nodeTurn }),
        flowKey,
        nodeKey,
        bubbleKey: nodeKey,
        ...(groupKey === undefined ? {} : { groupKey }),
      });
    }

    if (node.kind === "assistant-step") {
      let textBlockOccurrence = 0;
      for (let i = 0; i < node.data.blocks.length; i += 1) {
        const block = node.data.blocks[i];
        if (block === undefined) continue;

        if (block.kind === "text" && groupPart !== "reasoning") {
          const normalized = normalizeMarkdownForSearch(block.text);
          const before = matches.length;
          const keepGoing = pushOccurrences(
            normalized,
            {
              rowKey,
              ...(nodeTurn === undefined ? {} : { turn: nodeTurn }),
              flowKey,
              nodeKey,
              ...(groupKey === undefined ? {} : { groupKey }),
              turnToExpand: resolveTurnToExpand(node, nodeKey, nodeStore, groupPart, inGroup),
            },
            textBlockOccurrence,
          );
          textBlockOccurrence += matches.length - before;
          if (!keepGoing) return false;
        } else if (block.kind === "reasoning" && groupPart !== "response") {
          const normalized = normalizeMarkdownForSearch(block.text);
          const keepGoing = pushOccurrences(normalized, {
            rowKey,
            ...(nodeTurn === undefined ? {} : { turn: nodeTurn }),
            flowKey,
            nodeKey,
            reasoningBlockIndex: i,
            ...(groupKey === undefined ? {} : { groupKey }),
            turnToExpand: resolveTurnToExpand(node, nodeKey, nodeStore, "reasoning", inGroup),
          });
          if (!keepGoing) return false;
        }
      }
      return true;
    }

    if (node.kind === "tool-call") {
      const summaries: Array<{ readonly callId: string; readonly text: string }> = [];
      collectToolCallSummaryEntries(node.data.root, summaries, new Set());
      const turnToExpand = resolveTurnToExpand(node, nodeKey, nodeStore, groupPart, inGroup);
      for (const summary of summaries) {
        const keepGoing = pushOccurrences(summary.text, {
          rowKey,
          ...(nodeTurn === undefined ? {} : { turn: nodeTurn }),
          flowKey,
          nodeKey,
          callId: summary.callId,
          ...(groupKey === undefined ? {} : { groupKey }),
          ...(turnToExpand === undefined ? {} : { turnToExpand }),
        });
        if (!keepGoing) return false;
      }
      return true;
    }

    return true;
  };

  for (const entry of entries) {
    if (entry.kind === "node") {
      if (!visitNode(entry.key, chatRenderKey(entry), entry.groupPart, undefined, undefined)) break;
    } else {
      const group = groupedView?.groupSource(entry.key)?.getSnapshot();
      if (group === undefined) continue;
      const rowKey = chatRenderKey(entry);
      let shouldContinue = true;
      for (const member of group.members) {
        if (!visitNode(member.key, rowKey, member.groupPart, entry.key, group.data.turn)) {
          shouldContinue = false;
          break;
        }
      }
      if (!shouldContinue) break;
    }
  }

  if (!truncated) {
    for (const item of pendingInputs) {
      const rowKey = "requestId" in item ? `pending:${item.requestId}` : `steering:${item.id}`;
      const text = extractUserContentText(item.content);
      if (!pushOccurrences(text, { rowKey })) break;
    }
  }

  return { matches, truncated };
}

// ---------- DOM Range 收集与 CSS Custom Highlight 高亮管理 ----------

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "SVG", "TEXTAREA", "INPUT"]);
const BLOCK_TAGS = new Set([
  "ADDRESS",
  "ARTICLE",
  "ASIDE",
  "BLOCKQUOTE",
  "BR",
  "DD",
  "DETAILS",
  "DIV",
  "DL",
  "DT",
  "FIGCAPTION",
  "FIGURE",
  "FOOTER",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "HEADER",
  "HR",
  "LI",
  "MAIN",
  "NAV",
  "OL",
  "P",
  "PRE",
  "SECTION",
  "SUMMARY",
  "TABLE",
  "TBODY",
  "TD",
  "TFOOT",
  "TH",
  "THEAD",
  "TR",
  "UL",
]);

interface TextSegment {
  readonly node: Text;
  readonly start: number;
  readonly end: number;
}

/** 查找文本节点最近的块级祖先，用于在不同段落之间插入换行分隔，避免跨段误拼匹配。 */
function nearestBlockAncestor(node: Node, root: HTMLElement): Element | null {
  let current: Node | null = node.parentNode;
  while (current !== null && current !== root) {
    if (current instanceof Element && BLOCK_TAGS.has(current.tagName)) return current;
    current = current.parentNode;
  }
  return root;
}

/** 跳过不可见元素、控件浮窗与纯 UI 按钮区，避免误高亮搜索栏或操作按钮文字。 */
function shouldSkipTextNode(node: Text, root: HTMLElement): boolean {
  let current: Node | null = node.parentNode;
  while (current !== null && current !== root) {
    if (current instanceof Element) {
      if (SKIP_TAGS.has(current.tagName)) return true;
      if (current.getAttribute("aria-hidden") === "true") return true;
      if (current.hasAttribute("hidden")) return true;
      if (
        current.hasAttribute("data-chat-find-bar") ||
        current.hasAttribute("data-turn-navigation") ||
        current.hasAttribute("data-turn-process") ||
        current.hasAttribute("data-user-bubble-toggle-row") ||
        current.hasAttribute("data-chat-older-sentinel")
      ) {
        return true;
      }
    }
    current = current.parentNode;
  }
  return false;
}

/** 二分查找偏移量对应的 DOM TextSegment。 */
function locateSegment(segments: readonly TextSegment[], offset: number): TextSegment | undefined {
  let low = 0;
  let high = segments.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    const seg = segments[mid]!;
    if (offset < seg.start) high = mid - 1;
    else if (offset >= seg.end) low = mid + 1;
    else return seg;
  }
  return undefined;
}

/**
 * 遍历已渲染的 DOM 子树文本节点，返回全部匹配 `query` 的标准 DOM `Range` 列表。
 * 保留跨行内标签（如加粗、代码 span、Shiki token）的匹配，同时在块级边界处隔离。
 */
export function collectDomTextMatches(
  root: HTMLElement,
  query: string,
  matchCase: boolean,
  limit = MAX_CHAT_FIND_MATCHES,
): readonly Range[] {
  if (query.length === 0 || typeof document === "undefined") return [];
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const segments: TextSegment[] = [];
  const chunks: string[] = [];
  let cursor = 0;
  let lastBlock: Element | null = null;

  for (let current = walker.nextNode(); current !== null; current = walker.nextNode()) {
    const textNode = current as Text;
    const value = textNode.nodeValue;
    if (!value || shouldSkipTextNode(textNode, root)) continue;
    const block = nearestBlockAncestor(textNode, root);
    if (lastBlock !== null && block !== lastBlock) {
      chunks.push("\n");
      cursor += 1;
    }
    lastBlock = block;
    const start = cursor;
    const end = start + value.length;
    segments.push({ node: textNode, start, end });
    chunks.push(value);
    cursor = end;
  }

  if (segments.length === 0) return [];
  const combined = chunks.join("");
  const haystack = matchCase ? combined : combined.toLocaleLowerCase();
  const needle = matchCase ? query : query.toLocaleLowerCase();
  if (needle.length === 0) return [];

  const ranges: Range[] = [];
  let from = 0;
  while (from <= haystack.length - needle.length && ranges.length < limit) {
    const found = haystack.indexOf(needle, from);
    if (found < 0) break;
    const end = found + needle.length;
    const startSeg = locateSegment(segments, found);
    const endSeg = locateSegment(segments, end - 1);
    if (startSeg !== undefined && endSeg !== undefined) {
      const range = doc.createRange();
      range.setStart(startSeg.node, found - startSeg.start);
      range.setEnd(endSeg.node, end - endSeg.start);
      ranges.push(range);
    }
    from = end;
  }
  return ranges;
}

/** 转义属性选择器值，兼容缺失 `CSS.escape` 的测试 DOM 环境。 */
function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/[^a-zA-Z0-9_-]/gu, "\\$&");
}

/**
 * 在已挂载的聊天 DOM 中精确定位某条 `ChatFindMatch` 对应的文本 `Range`。
 * 优先窄化到单个推理块 / 工具调用行 / 节点容器，确保即使同页有多个重复关键词也能精准高亮当前项。
 */
export function locateMatchRangeInDom(
  container: HTMLElement,
  match: ChatFindMatch,
  query: string,
  matchCase: boolean,
): Range | undefined {
  let scope: HTMLElement | null = null;
  if (match.flowKey !== undefined) {
    scope = container.querySelector<HTMLElement>(
      `[data-chat-flow-key="${escapeAttrValue(match.flowKey)}"]`,
    );
  }
  if (scope === null && match.nodeKey !== undefined) {
    scope = container.querySelector<HTMLElement>(
      `[data-chat-node-key="${escapeAttrValue(match.nodeKey)}"]`,
    );
  }
  if (scope === null) {
    scope = container.querySelector<HTMLElement>(
      `[data-chat-row-key="${escapeAttrValue(match.rowKey)}"]`,
    );
  }
  if (scope === null) return undefined;

  if (match.reasoningBlockIndex !== undefined) {
    const reasoningScope = scope.querySelector<HTMLElement>(
      `[data-chat-reasoning-index="${String(match.reasoningBlockIndex)}"]`,
    );
    if (reasoningScope !== null) {
      // 仅搜索已展开的思考正文，避免落到折叠摘要上。
      const bodyScope =
        reasoningScope.querySelector<HTMLElement>("[data-chat-reasoning-body]") ?? reasoningScope;
      scope = bodyScope;
    }
  } else if (match.callId !== undefined) {
    const callScope = scope.querySelector<HTMLElement>(
      `[data-chat-call-id="${escapeAttrValue(match.callId)}"]`,
    );
    if (callScope !== null) scope = callScope;
  }

  const ranges = collectDomTextMatches(scope, query, matchCase);
  if (ranges.length === 0) return undefined;
  return ranges[Math.min(match.occurrenceInTarget, ranges.length - 1)];
}

/** 检查系统是否启用减少动态效果。 */
function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * 将当前激活的 `Range` 平滑滚动到舒适的阅读区域：
 * 1. 若位于限高的过程组内（`[data-step-process-body]`），先滚动该过程组内层容器；
 * 2. 再调整外层主会话滚动容器，避开顶部 headerInset 与浮动搜索栏。
 */
export function scrollMatchRangeIntoView(
  range: Range,
  outerScroller: HTMLElement | null,
  headerInset = 0,
): void {
  const behavior: ScrollBehavior = prefersReducedMotion() ? "auto" : "smooth";
  const anchorEl =
    range.startContainer instanceof Element
      ? range.startContainer
      : range.startContainer.parentElement;

  // 第一步：若命中在限高过程组内，先让内层容器滚到可见。
  const innerProcessBody = anchorEl?.closest<HTMLElement>("[data-step-process-body]") ?? null;
  if (
    innerProcessBody !== null &&
    innerProcessBody.scrollHeight > innerProcessBody.clientHeight + 1 &&
    typeof range.getBoundingClientRect === "function"
  ) {
    const rect = range.getBoundingClientRect();
    const bodyRect = innerProcessBody.getBoundingClientRect();
    if (rect.height > 0 && bodyRect.height > 0) {
      const offsetTop = rect.top - bodyRect.top;
      if (offsetTop < 24 || rect.bottom > bodyRect.bottom - 24) {
        const nextInnerTop = Math.max(
          0,
          innerProcessBody.scrollTop + offsetTop - bodyRect.height * 0.4,
        );
        if (typeof innerProcessBody.scrollTo === "function") {
          innerProcessBody.scrollTo({ top: nextInnerTop, behavior: "auto" });
        } else {
          innerProcessBody.scrollTop = nextInnerTop;
        }
      }
    }
  }

  // 第二步：调整外层会话滚动条，避开顶部 header 与搜索栏高度。
  if (outerScroller !== null && typeof range.getBoundingClientRect === "function") {
    const rect = range.getBoundingClientRect();
    const scrollerRect = outerScroller.getBoundingClientRect();
    if ((rect.width > 0 || rect.height > 0) && scrollerRect.height > 0) {
      const topSafe = headerInset + 96;
      const bottomSafe = 120;
      const topOffset = rect.top - scrollerRect.top;
      const inBand = topOffset >= topSafe && topOffset <= scrollerRect.height - bottomSafe;
      if (!inBand) {
        const nextTop = Math.max(
          0,
          outerScroller.scrollTop + topOffset - Math.max(topSafe + 20, scrollerRect.height * 0.36),
        );
        if (typeof outerScroller.scrollTo === "function") {
          outerScroller.scrollTo({ top: nextTop, behavior });
        } else {
          outerScroller.scrollTop = nextTop;
        }
      }
      return;
    }
  }

  if (anchorEl !== null && typeof anchorEl.scrollIntoView === "function") {
    anchorEl.scrollIntoView({ block: "center", inline: "nearest", behavior });
  }
}

/** 提取用户在会话容器内当前选中的单行短文本，用作按下 Cmd/Ctrl+F 时的默认搜索词。 */
export function selectedChatFindSeed(container: HTMLElement | null): string | undefined {
  if (container === null || typeof window === "undefined") return undefined;
  const selection = window.getSelection?.();
  if (selection === null || selection === undefined || selection.isCollapsed) return undefined;
  const anchor = selection.anchorNode;
  if (anchor === null || !container.contains(anchor)) return undefined;
  const text = selection.toString().trim();
  if (text.length === 0 || text.length > 120 || text.includes("\n")) return undefined;
  return text;
}

// ---------- CSS Custom Highlight 多窗格协调注册表 ----------

interface ChatHighlightEntry {
  readonly all: readonly Range[];
  readonly active: Range | undefined;
}

const chatHighlightRegistry = new Map<object, ChatHighlightEntry>();

/** 检测当前运行时是否支持浏览器原生 CSS Custom Highlight API。 */
function supportsCustomHighlight(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS && typeof Highlight !== "undefined";
}

/** 合并所有活跃会话窗格的高亮 Range 并刷新到 `CSS.highlights`，分屏时互不覆盖。 */
function flushChatHighlights(): void {
  if (!supportsCustomHighlight()) return;
  const mergedAll: Range[] = [];
  const mergedActive: Range[] = [];
  for (const entry of chatHighlightRegistry.values()) {
    for (const range of entry.all) {
      if (range.startContainer.isConnected && range.endContainer.isConnected) {
        mergedAll.push(range);
      }
    }
    if (
      entry.active !== undefined &&
      entry.active.startContainer.isConnected &&
      entry.active.endContainer.isConnected
    ) {
      mergedActive.push(entry.active);
    }
  }
  const highlights = (CSS as unknown as { highlights: Map<string, Highlight> }).highlights;
  if (mergedAll.length > 0) {
    highlights.set(CHAT_FIND_HIGHLIGHT_ALL, new Highlight(...mergedAll));
  } else {
    highlights.delete(CHAT_FIND_HIGHLIGHT_ALL);
  }
  if (mergedActive.length > 0) {
    highlights.set(CHAT_FIND_HIGHLIGHT_ACTIVE, new Highlight(...mergedActive));
  } else {
    highlights.delete(CHAT_FIND_HIGHLIGHT_ACTIVE);
  }
}

/** 同步单个会话窗格的搜索高亮（全部命中 + 当前激活命中）。 */
export function syncChatFindHighlights(
  owner: object,
  allRanges: readonly Range[],
  activeRange: Range | undefined,
): void {
  if (allRanges.length === 0 && activeRange === undefined) {
    chatHighlightRegistry.delete(owner);
  } else {
    chatHighlightRegistry.set(owner, { all: allRanges, active: activeRange });
  }
  flushChatHighlights();
}

/** 清除单个会话窗格注册的搜索高亮。 */
export function clearChatFindHighlights(owner: object): void {
  if (!chatHighlightRegistry.delete(owner)) return;
  flushChatHighlights();
}
