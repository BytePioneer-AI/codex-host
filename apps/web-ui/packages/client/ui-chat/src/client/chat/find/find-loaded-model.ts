/**
 * 已加载会话窗口的模型层搜索索引与瞬态展开目标映射：
 * - 直接扫描当前会话已加载的全部轮次、折叠过程组、推理正文与工具名/参数摘要，
 *   不受虚拟滚动卸载和已完成轮次/过程组折叠影响；
 * - 刻意排除海量工具输出正文，保持检索信噪比与低延迟；
 * - 复用 `foldFindQuery` 的空白折叠与大小写归一化规则，确保模型层计数与 DOM Range 定位一致。
 */
import type {
  ConversationGroupedView,
  GroupKey,
  RenderEntry,
  ToolArgs,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatNode } from "../../contract/chat-nodes.ts";
import { isRunningTool } from "../../contract/chat-nodes.ts";
import type { ChatNodeStore, ToolCallBlock } from "../../contract/snapshot.ts";
import { chatRenderKey } from "../render-entry.ts";
import { messageIdOfNode } from "../chat-row-visibility.ts";
import type { PendingInput } from "../virtual-rows.ts";
import type { ChatSearchRevealTarget } from "../virtual-state-context.tsx";
import { foldFindQuery } from "./find-model.ts";

/** 单次页内模型层检索最大保留命中数，防止输入单字符在超长会话中造成卡顿。 */
export const MAX_LOADED_CHAT_FIND_MATCHES = 2000;

/** 提取工具参数摘要时关注的关键字段，避免读取海量工具输出。 */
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

export interface LoadedChatFindMatch {
  /** 列表内稳定唯一标识。 */
  readonly id: string;
  /** 对应虚拟列表行 key，供 `revealRowByKey` 定位挂载。 */
  readonly rowKey: string;
  /** 所属渲染轮次号。 */
  readonly turn?: number | undefined;
  /** 对应消息锚点 seq（用于与后端分页命中对齐）。 */
  readonly seq?: number | undefined;
  /** 对应外部稳定 messageId（用于与后端分页命中对齐）。 */
  readonly messageId?: string | undefined;
  /** 对应 `ChatNodeSeat` 的 `data-chat-flow-key`（pending 输入为空）。 */
  readonly flowKey?: string | undefined;
  /** 对应节点 key（用于定位或临时展开长气泡/推理块）。 */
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
  /** 命中在目标 DOM 作用域（单节点 / 单推理块 / 单工具行）内的顺序序号（0-based）。 */
  readonly occurrenceInTarget: number;
}

export interface LoadedChatFindResult {
  readonly matches: readonly LoadedChatFindMatch[];
  readonly truncated: boolean;
}

export interface CollectLoadedChatMatchesInput {
  readonly entries: readonly RenderEntry[];
  readonly groupedView: ConversationGroupedView<"chat"> | undefined;
  readonly nodeStore: ChatNodeStore;
  readonly pendingInputs?: readonly PendingInput[] | undefined;
  readonly query: string;
  readonly limit?: number | undefined;
}

/**
 * 轻量剥离常见 Markdown 语法标记（保留围栏代码块原文，不误删代码里的星号或反引号），
 * 使模型层文本匹配与渲染后的纯文本视图保持一致，不丢失文字顺序。
 */
export function normalizeMarkdownForSearch(raw: string): string {
  if (raw.length === 0) return "";
  const stripProseMarkdown = (segment: string): string =>
    segment
      .replace(/!\[([^\]]*)\]\([^)]*\)/gu, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
      .replace(/`{1,3}([^`\n]+)`{1,3}/gu, "$1")
      .replace(/\*\*([^*]+)\*\*/gu, "$1")
      .replace(/__([^_]+)__/gu, "$1")
      .replace(/~~([^~]+)~~/gu, "$1")
      .replace(
        /(^|[\s(（【「『"'])\*([^*\s](?:[^*]*[^*\s])?)\*(?=$|[\s.,!?;:)）】」』"'])/gmu,
        "$1$2",
      )
      .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gmu, "");

  // 按围栏代码块切分：代码块正文原样保留（仅去掉围栏标记行），普通段落剥离行内 Markdown。
  const parts: string[] = [];
  const fenceRe = /^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n([\s\S]*?)^[ \t]{0,3}\1[ \t]*$/gmu;
  let lastIndex = 0;
  for (const match of raw.matchAll(fenceRe)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      parts.push(stripProseMarkdown(raw.slice(lastIndex, start)));
    }
    parts.push(match[2] ?? "");
    lastIndex = start + match[0].length;
  }
  if (lastIndex < raw.length) {
    parts.push(stripProseMarkdown(raw.slice(lastIndex)));
  }
  return parts.join("");
}

/** 统计已折叠关键词在归一化文本中的非重叠出现次数。 */
function countFoldedOccurrences(
  rawText: string,
  foldedNeedle: string,
  remainingLimit: number,
): { readonly count: number; readonly truncated: boolean } {
  if (foldedNeedle.length === 0 || rawText.length === 0 || remainingLimit <= 0) {
    return { count: 0, truncated: false };
  }
  const haystack = foldFindQuery(rawText);
  if (haystack.length < foldedNeedle.length) {
    return { count: 0, truncated: false };
  }
  let count = 0;
  let from = 0;
  while (from <= haystack.length - foldedNeedle.length) {
    const found = haystack.indexOf(foldedNeedle, from);
    if (found < 0) break;
    if (count >= remainingLimit) {
      return { count, truncated: true };
    }
    count += 1;
    from = found + foldedNeedle.length;
  }
  return { count, truncated: false };
}

/**
 * 判断某个节点是否隶属于可折叠的已完成轮次过程区；
 * 最终答复正文（`answerSteps` 的 `response` 部分）即使轮次折叠也始终可见，无需展开整轮。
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

/** 从单个 `ToolArgs` 中提取用于搜索的摘要字段文本，避免读取超大或未加载字段。 */
function extractToolArgsSummary(args: ToolArgs): string {
  const parts: string[] = [];
  for (const key of TOOL_SEARCH_ARG_KEYS) {
    if (!args.has(key)) continue;
    const prefix = args.textPrefix(key, TOOL_ARG_PREFIX_LIMIT);
    // The generic tool row renders only the first line of a description.
    if (key === "description") {
      const raw = prefix ?? args.value(key);
      if (typeof raw === "string") parts.push(raw.split("\n", 1)[0]?.trim() ?? "");
      continue;
    }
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

/** 递归提取工具调用及其嵌套子调用的工具名与关键参数摘要（不扫描工具结果输出）。 */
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

/** 从用户或 steering 消息内容块中提取纯文本。 */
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

/** 计算与 `ChatNodeSeat` 一致的 `data-chat-flow-key`。 */
function flowKeyFor(nodeKey: string, groupPart?: string | undefined): string {
  return groupPart === undefined || groupPart === "response"
    ? nodeKey
    : JSON.stringify([nodeKey, groupPart]);
}

/**
 * 在模型层扫描当前会话已加载的全部节点与折叠过程组，返回按阅读顺序排列的命中列表。
 */
export function collectLoadedChatMatches(
  input: CollectLoadedChatMatchesInput,
): LoadedChatFindResult {
  const {
    entries,
    groupedView,
    nodeStore,
    pendingInputs = [],
    query,
    limit = MAX_LOADED_CHAT_FIND_MATCHES,
  } = input;

  const foldedNeedle = foldFindQuery(query);
  if (foldedNeedle.length === 0 || limit <= 0) {
    return { matches: [], truncated: false };
  }

  const matches: LoadedChatFindMatch[] = [];
  let truncated = false;

  const pushOccurrences = (
    text: string,
    template: Omit<LoadedChatFindMatch, "id" | "occurrenceInTarget">,
    baseOccurrence = 0,
  ): boolean => {
    const remaining = limit - matches.length;
    if (remaining <= 0) {
      truncated = true;
      return false;
    }
    const result = countFoldedOccurrences(text, foldedNeedle, remaining);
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
    const seq = node.anchorSeq;
    const messageId = messageIdOfNode(node);

    if (node.kind === "user" || node.kind === "steering") {
      const text = extractUserContentText(node.data.content);
      return pushOccurrences(text, {
        rowKey,
        ...(nodeTurn === undefined ? {} : { turn: nodeTurn }),
        seq,
        ...(messageId === undefined ? {} : { messageId }),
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
              seq,
              ...(messageId === undefined ? {} : { messageId }),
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
            seq,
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
          seq,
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

/** 将一条模型层命中转换为 `ChatVirtualUiState.setSearchReveal` 所需的瞬态展开目标。 */
export function revealTargetForLoadedMatch(
  match: LoadedChatFindMatch | undefined,
): ChatSearchRevealTarget | null {
  if (match === undefined) return null;
  const hasTurn = match.turnToExpand !== undefined;
  const hasGroup = match.groupKey !== undefined;
  const hasReasoning = match.nodeKey !== undefined && match.reasoningBlockIndex !== undefined;
  const hasBubble = match.bubbleKey !== undefined;
  if (!hasTurn && !hasGroup && !hasReasoning && !hasBubble) return null;
  return {
    ...(hasTurn ? { turn: match.turnToExpand } : {}),
    ...(hasGroup ? { groupKey: match.groupKey, groupMemberKey: match.nodeKey } : {}),
    ...(hasReasoning
      ? { nodeKey: match.nodeKey, reasoningBlockIndex: match.reasoningBlockIndex }
      : {}),
    ...(hasBubble ? { bubbleKey: match.bubbleKey } : {}),
  };
}
