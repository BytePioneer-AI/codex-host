/**
 * 单会话未加载历史检索与按需加载编排：
 * 1. 对齐前端 `chat-find.ts` 的 Phase 1 文本抽取范围（用户消息、助手正文/阶段回复、
 *    思考正文与工具参数摘要），绝不扫描海量工具输出；
 * 2. 轻量只读扫描尚未发送给前端的更早历史轮次，返回每个命中轮次的 `turnId`、命中次数与片段；
 * 3. 当用户向上/向下跳转到未加载轮次时，通过 `ensureTurnLoaded` 将历史精准加载到目标轮次并返回 `seq`。
 */
import type { ChItem, ChThreadView, ChTurn } from "./ch-thread-view.ts";
import { ChThreadHistory, resolveProjectedTurnAnchor } from "./ch-thread-history.ts";
import type { WireEvent } from "./session-log.ts";
import { requestOf } from "./store.ts";
import { toolOutputRecords } from "./tool-output.ts";
import { RpcError, type RpcRegistry } from "./transport.ts";

/** 单次跨分页历史检索最大保留命中次数。 */
export const MAX_HISTORY_FIND_MATCHES = 2000;
/** 单次后台扫描未加载原生历史的最大页数（每页 5 轮，默认最多向前扫描 300 轮）。 */
export const MAX_HISTORY_FIND_PAGES = 60;
/** 查询关键词最大 UTF-16 长度上限，与 `session/search` 保持防御一致。 */
export const MAX_HISTORY_FIND_QUERY_LENGTH = 512;

/** 提取工具参数摘要时关注的关键字段，与前端 Phase 1 保持一致。 */
const TOOL_SUMMARY_ARG_KEYS = [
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

const TOOL_ARG_CHAR_LIMIT = 512;
const SNIPPET_RADIUS = 36;

export interface SessionHistoryTurnMatch {
  /** 原生轮次 ID（跨分页稳定标识）。 */
  readonly turnId: string;
  /** 该轮内命中的非重叠次数。 */
  readonly matchCount: number;
  /** 首个命中的上下文片段（已归一化空白）。 */
  readonly snippet: string;
  /** 若该轮已投影在服务端 `SessionLog` 中，附带其渲染 `turn/start` seq。 */
  readonly seq?: number | undefined;
  /** 若该轮已投影在服务端 `SessionLog` 中，附带其渲染轮次号。 */
  readonly renderTurn?: number | undefined;
}

export interface SessionFindInHistoryResult {
  /** 按时间从旧到新排列的未加载命中轮次列表。 */
  readonly matches: readonly SessionHistoryTurnMatch[];
  /** 所有未加载命中轮次的命中次数之和。 */
  readonly totalMatches: number;
  /** 是否因达到页数或命中上限而截断。 */
  readonly truncated: boolean;
}

export interface SessionLoadHistoryTurnResult {
  readonly loaded: boolean;
  readonly seq?: number | undefined;
  readonly renderTurn?: number | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 轻量剥离常见 Markdown 行内标记，使服务端匹配结果与前端渲染文本一致。 */
export function normalizeHistoryMarkdownForSearch(raw: string): string {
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

/** 从 `arguments` 对象或 JSON 字符串中提取工具参数摘要。 */
function extractToolArgumentsSummary(rawArgs: unknown): string {
  let obj: Record<string, unknown> | undefined;
  if (isRecord(rawArgs)) {
    obj = rawArgs;
  } else if (typeof rawArgs === "string" && rawArgs.trim().startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(rawArgs);
      if (isRecord(parsed)) obj = parsed;
    } catch {
      return rawArgs.slice(0, TOOL_ARG_CHAR_LIMIT);
    }
  }
  if (obj === undefined) return "";

  const parts: string[] = [];
  for (const key of TOOL_SUMMARY_ARG_KEYS) {
    const val = obj[key];
    if (typeof val === "string" && val.trim() !== "") {
      parts.push(val.trim().slice(0, TOOL_ARG_CHAR_LIMIT));
    } else if (Array.isArray(val)) {
      for (const item of val) {
        if (typeof item === "string" && item.trim() !== "") {
          parts.push(item.trim().slice(0, TOOL_ARG_CHAR_LIMIT));
        } else if (
          isRecord(item) &&
          typeof item.question === "string" &&
          item.question.trim() !== ""
        ) {
          parts.push(item.question.trim().slice(0, TOOL_ARG_CHAR_LIMIT));
        }
      }
    }
  }
  return parts.join(" ");
}

/** 从 `userMessage` 的 `content` 数组中提取纯文本。 */
function extractUserMessageText(item: ChItem): string {
  if (typeof item.text === "string" && item.text.trim() !== "") return item.text;
  if (!Array.isArray(item.content)) return "";
  const parts: string[] = [];
  for (const part of item.content) {
    if (!isRecord(part)) continue;
    if (
      (part.type === "text" || part.type === "input_text") &&
      typeof part.text === "string" &&
      part.text.length > 0
    ) {
      parts.push(part.text);
    }
  }
  return parts.join("\n");
}

/**
 * 提取单轮原生 `ChTurn` 中可供 Phase 1/2 检索的文本段：
 * 覆盖用户消息、助手正文/阶段回复、思考正文与工具名/参数摘要，不索引工具输出正文。
 */
export function extractChTurnSearchSegments(turn: ChTurn): readonly string[] {
  const segments: string[] = [];
  for (const item of turn.items) {
    switch (item.type) {
      case "userMessage": {
        const text = extractUserMessageText(item);
        if (text.length > 0) segments.push(text);
        break;
      }
      case "agentMessage":
      case "plan": {
        const raw = String(item.codexhostNativeText ?? item.text ?? "");
        const normalized = normalizeHistoryMarkdownForSearch(raw);
        if (normalized.length > 0) segments.push(normalized);
        break;
      }
      case "reasoning": {
        const parts: string[] = [];
        if (Array.isArray(item.summary)) {
          for (const entry of item.summary) {
            if (typeof entry === "string" && entry.length > 0) parts.push(entry);
            else if (isRecord(entry) && typeof entry.text === "string" && entry.text.length > 0) {
              parts.push(entry.text);
            }
          }
        }
        if (Array.isArray(item.content)) {
          for (const entry of item.content) {
            if (typeof entry === "string" && entry.length > 0) parts.push(entry);
            else if (isRecord(entry) && typeof entry.text === "string" && entry.text.length > 0) {
              parts.push(entry.text);
            }
          }
        }
        const normalized = normalizeHistoryMarkdownForSearch(parts.join("\n\n"));
        if (normalized.length > 0) segments.push(normalized);
        break;
      }
      case "commandExecution": {
        const cmd = typeof item.command === "string" ? item.command.trim() : "";
        const desc = typeof item.description === "string" ? item.description.trim() : "";
        const combined = [desc, cmd].filter(Boolean).join(" ");
        if (combined.length > 0) segments.push(combined);
        break;
      }
      case "mcpToolCall":
      case "dynamicToolCall": {
        const name = String(item.tool ?? item.name ?? "").trim();
        const argsSummary = extractToolArgumentsSummary(item.arguments);
        const combined = [name, argsSummary].filter(Boolean).join(" ");
        if (combined.length > 0) segments.push(combined);
        break;
      }
      case "webSearch": {
        const query = typeof item.query === "string" ? item.query.trim() : "";
        const combined = query ? `web_search ${query}` : "web_search";
        segments.push(combined);
        break;
      }
      case "fileChange": {
        if (Array.isArray(item.changes)) {
          const paths = item.changes
            .map((change) =>
              isRecord(change) && typeof change.path === "string" ? change.path : "",
            )
            .filter((value) => value.length > 0);
          if (paths.length > 0) segments.push(paths.join(" "));
        }
        break;
      }
      case "collabAgentToolCall":
      case "subAgentActivity": {
        const tool = typeof item.tool === "string" ? item.tool : "";
        const prompt =
          typeof item.prompt === "string" ? (item.prompt.split(/\r?\n/u)[0] ?? "") : "";
        const combined = [tool, prompt.trim()].filter(Boolean).join(" ");
        if (combined.length > 0) segments.push(combined);
        break;
      }
      default:
        break;
    }
  }
  return segments;
}

/** 构造首次命中附近的简洁上下文片段。 */
function buildExcerpt(text: string, matchStart: number, matchLen: number): string {
  const start = Math.max(0, matchStart - SNIPPET_RADIUS);
  const end = Math.min(text.length, matchStart + matchLen + SNIPPET_RADIUS);
  const core = text.slice(start, end).replace(/\s+/gu, " ").trim();
  return `${start > 0 ? "…" : ""}${core}${end < text.length ? "…" : ""}`;
}

/** 统计单轮 `ChTurn` 中非重叠命中次数并提取首个命中片段。 */
export function matchTurnText(
  turn: ChTurn,
  query: string,
  matchCase: boolean,
  remainingLimit: number,
): { readonly count: number; readonly snippet: string; readonly truncated: boolean } {
  if (query.length === 0 || remainingLimit <= 0) {
    return { count: 0, snippet: "", truncated: false };
  }
  const needle = matchCase ? query : query.toLocaleLowerCase();
  if (needle.length === 0) return { count: 0, snippet: "", truncated: false };

  let count = 0;
  let snippet = "";
  const segments = extractChTurnSearchSegments(turn);
  for (const segment of segments) {
    const haystack = matchCase ? segment : segment.toLocaleLowerCase();
    let from = 0;
    while (from <= haystack.length - needle.length) {
      const found = haystack.indexOf(needle, from);
      if (found < 0) break;
      if (count >= remainingLimit) {
        return { count, snippet, truncated: true };
      }
      if (snippet === "") {
        snippet = buildExcerpt(segment, found, needle.length);
      }
      count += 1;
      from = found + needle.length;
    }
  }
  return { count, snippet, truncated: false };
}

/** 校验并解析 `session/findInHistory` 请求参数。 */
export function parseFindInHistoryRequest(args: unknown): {
  readonly sessionId: string;
  readonly query: string;
  readonly matchCase: boolean;
  readonly beforeSeq?: number | undefined;
} {
  const req = isRecord(args) && isRecord(args.request) ? args.request : isRecord(args) ? args : {};
  const sessionId = typeof req.sessionId === "string" ? req.sessionId.trim() : "";
  if (sessionId === "") {
    throw new RpcError("session/find-invalid", "sessionId is required.");
  }
  const rawQuery = typeof req.query === "string" ? req.query : "";
  if (rawQuery.length > MAX_HISTORY_FIND_QUERY_LENGTH) {
    throw new RpcError("session/find-invalid", "Search query exceeds maximum length.");
  }
  const matchCase = req.matchCase === true;
  const beforeSeq =
    typeof req.beforeSeq === "number" && Number.isSafeInteger(req.beforeSeq) && req.beforeSeq >= 0
      ? req.beforeSeq
      : undefined;
  return { sessionId, query: rawQuery, matchCase, beforeSeq };
}

/** 校验并解析 `session/loadHistoryTurn` 请求参数。 */
export function parseLoadHistoryTurnRequest(args: unknown): {
  readonly sessionId: string;
  readonly turnId: string;
} {
  const req = isRecord(args) && isRecord(args.request) ? args.request : isRecord(args) ? args : {};
  const sessionId = typeof req.sessionId === "string" ? req.sessionId.trim() : "";
  const turnId = typeof req.turnId === "string" ? req.turnId.trim() : "";
  if (sessionId === "" || turnId === "") {
    throw new RpcError("session/find-invalid", "sessionId and turnId are required.");
  }
  return { sessionId, turnId };
}

/**
 * 收集服务端内存日志中早于前端窗口（`seq < beforeSeq`）的已完成轮次及锚点坐标。
 */
function collectInMemoryEarlierTurns(
  view: ChThreadView,
  beforeSeq: number,
): Array<{ readonly turn: ChTurn; readonly seq: number; readonly renderTurn: number }> {
  const turnsById = new Map<string, ChTurn>();
  for (const turn of view.thread.turns) turnsById.set(turn.id, turn);

  const startSeqByRenderTurn = new Map<number, number>();
  const earlier: Array<{
    readonly turn: ChTurn;
    readonly seq: number;
    readonly renderTurn: number;
  }> = [];
  for (const event of view.log.events) {
    const data = event.data as { turn?: unknown } | undefined;
    if (typeof data?.turn !== "number") continue;
    const renderTurn = data.turn;
    if (event.type === "turn/start" || !startSeqByRenderTurn.has(renderTurn)) {
      startSeqByRenderTurn.set(renderTurn, event.seq);
    }
    if (event.type !== "turn/end") continue;
    const startSeq = startSeqByRenderTurn.get(renderTurn);
    if (startSeq === undefined || startSeq >= beforeSeq) continue;
    const turnId = view.forkTurnId(event.seq);
    if (turnId === undefined) continue;
    const turn = turnsById.get(turnId);
    if (turn !== undefined) {
      earlier.push({ turn, seq: startSeq, renderTurn });
    }
  }
  return earlier;
}

/**
 * 扫描当前会话尚未加载到前端窗口（`seq < beforeSeq` 或位于更早原生分页）的历史轮次。
 * 返回结果严格按时间从旧到新排列，方便前端直接拼接在本地命中列表之前。
 */
export async function findInThreadHistory(
  view: ChThreadView,
  options: {
    readonly query: string;
    readonly matchCase: boolean;
    readonly beforeSeq?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly maxPages?: number | undefined;
    readonly maxMatches?: number | undefined;
  },
): Promise<SessionFindInHistoryResult> {
  const {
    query,
    matchCase,
    beforeSeq,
    signal,
    maxPages = MAX_HISTORY_FIND_PAGES,
    maxMatches = MAX_HISTORY_FIND_MATCHES,
  } = options;

  if (query.length === 0) {
    return { matches: [], totalMatches: 0, truncated: false };
  }

  // 1. 收集服务端内存里比前端窗口更早的已投影轮次（如 prefetchOlder 提前拉取的页）。
  const inMemoryEarlier =
    beforeSeq === undefined ? [] : collectInMemoryEarlierTurns(view, beforeSeq);

  // 2. 若视图支持向前分页，轻量只读扫描尚未拉入 `view.thread.turns` 的更早原生轮次。
  let olderTurns: readonly ChTurn[] = [];
  let pagesTruncated = false;
  if (view instanceof ChThreadHistory && view.hasMoreHistory) {
    const scanned = await view.scanUnloadedOlderTurns({ maxPages, signal });
    olderTurns = scanned.turns;
    pagesTruncated = scanned.truncated;
  }

  if (signal?.aborted) {
    return { matches: [], totalMatches: 0, truncated: false };
  }

  // 3. 按时间从旧到新依次统计命中：先更早原生未加载轮次，再服务端内存中早于前端窗口的轮次。
  const matches: SessionHistoryTurnMatch[] = [];
  let totalMatches = 0;
  let matchTruncated = false;

  for (const turn of olderTurns) {
    const remaining = maxMatches - totalMatches;
    if (remaining <= 0) {
      matchTruncated = true;
      break;
    }
    const found = matchTurnText(turn, query, matchCase, remaining);
    if (found.count > 0) {
      matches.push({
        turnId: turn.id,
        matchCount: found.count,
        snippet: found.snippet,
      });
      totalMatches += found.count;
    }
    if (found.truncated) {
      matchTruncated = true;
      break;
    }
  }

  if (!matchTruncated) {
    for (const entry of inMemoryEarlier) {
      const remaining = maxMatches - totalMatches;
      if (remaining <= 0) {
        matchTruncated = true;
        break;
      }
      const found = matchTurnText(entry.turn, query, matchCase, remaining);
      if (found.count > 0) {
        matches.push({
          turnId: entry.turn.id,
          matchCount: found.count,
          snippet: found.snippet,
          seq: entry.seq,
          renderTurn: entry.renderTurn,
        });
        totalMatches += found.count;
      }
      if (found.truncated) {
        matchTruncated = true;
        break;
      }
    }
  }

  return {
    matches,
    totalMatches,
    truncated: pagesTruncated || matchTruncated,
  };
}

/**
 * 将指定未加载的原生轮次 `turnId` 拉入服务端 `SessionLog`，并返回前端 `loadThrough(seq)` 所需的锚点坐标。
 */
export async function loadThreadHistoryTurn(
  view: ChThreadView,
  turnId: string,
  maxPages = MAX_HISTORY_FIND_PAGES,
): Promise<SessionLoadHistoryTurnResult> {
  const existing = resolveProjectedTurnAnchor(view, turnId);
  if (existing !== undefined) {
    return { loaded: true, seq: existing.seq, renderTurn: existing.renderTurn };
  }
  if (view instanceof ChThreadHistory) {
    const loadedAnchor = await view.ensureTurnLoaded(turnId, maxPages);
    if (loadedAnchor !== undefined) {
      return { loaded: true, seq: loadedAnchor.seq, renderTurn: loadedAnchor.renderTurn };
    }
  }
  return { loaded: false };
}

/** 会话历史分页与检索 RPC 集合（本地与远端共用同一方法名集合）。 */
export const SESSION_HISTORY_RPC_METHODS = new Set([
  "session/page",
  "session/findInHistory",
  "session/loadHistoryTurn",
]);

/** 判断 RPC 方法是否属于单会话历史分页/检索类只读接口。 */
export function isSessionHistoryRpcMethod(method: string): boolean {
  return SESSION_HISTORY_RPC_METHODS.has(method);
}

/**
 * 为本地会话注册 `session/page`、`session/findInHistory` 与 `session/loadHistoryTurn` 三个历史 RPC。
 */
export function registerSessionHistoryRpcs(
  rpc: RpcRegistry,
  deps: {
    readonly isUnboundDraft: (sessionId: string) => boolean;
    readonly loadView: (sessionId: string) => Promise<ChThreadHistory>;
    readonly trackPageRead: <T>(view: ChThreadHistory, work: () => Promise<T>) => Promise<T>;
    readonly syncMessageSearch: (view: ChThreadHistory) => void;
  },
): void {
  rpc.register("session/page", async (args) => {
    const req = requestOf<{
      address: { sessionId: string };
      throughSeq: number;
      beforeSeq?: number;
      maxMessages?: number;
    }>(args);
    const view = await deps.loadView(req.address.sessionId);
    const page = await deps.trackPageRead(view, () =>
      view.olderPage(req.throughSeq, req.beforeSeq, req.maxMessages),
    );
    deps.syncMessageSearch(view);
    return {
      ...page,
      records: toolOutputRecords(
        view.log,
        page.records as Array<{ type: "event"; event: WireEvent }>,
      ),
    };
  });
  rpc.register("session/findInHistory", async (args, context) => {
    const req = parseFindInHistoryRequest(args);
    if (deps.isUnboundDraft(req.sessionId)) {
      return { matches: [], totalMatches: 0, truncated: false };
    }
    const view = await deps.loadView(req.sessionId);
    return findInThreadHistory(view, {
      query: req.query,
      matchCase: req.matchCase,
      beforeSeq: req.beforeSeq,
      signal: context.signal,
    });
  });
  rpc.register("session/loadHistoryTurn", async (args) => {
    const req = parseLoadHistoryTurnRequest(args);
    if (deps.isUnboundDraft(req.sessionId)) {
      return { loaded: false };
    }
    const view = await deps.loadView(req.sessionId);
    const result = await deps.trackPageRead(view, () => loadThreadHistoryTurn(view, req.turnId));
    if (result.loaded) {
      deps.syncMessageSearch(view);
    }
    return result;
  });
}

/**
 * 统一处理远端会话的 `session/page`、`session/findInHistory` 与 `session/loadHistoryTurn` 请求。
 */
export async function handleRemoteSessionHistoryRpc(
  method: string,
  view: ChThreadView,
  request: Record<string, unknown>,
  trackPageRead: <T>(work: () => T | Promise<T>) => Promise<T>,
): Promise<unknown> {
  if (method === "session/page") {
    const throughSeq = Number(request.throughSeq);
    const beforeSeq = typeof request.beforeSeq === "number" ? request.beforeSeq : undefined;
    const maxMessages = typeof request.maxMessages === "number" ? request.maxMessages : 20;
    const page = await trackPageRead(() =>
      view instanceof ChThreadHistory
        ? view.olderPage(throughSeq, beforeSeq, maxMessages)
        : view.log.page(throughSeq, beforeSeq, { maxMessages }),
    );
    return {
      ...page,
      records: toolOutputRecords(
        view.log,
        page.records as Array<{ type: "event"; event: WireEvent }>,
      ),
    };
  }
  if (method === "session/findInHistory") {
    const req = parseFindInHistoryRequest(request);
    return findInThreadHistory(view, {
      query: req.query,
      matchCase: req.matchCase,
      beforeSeq: req.beforeSeq,
    });
  }
  if (method === "session/loadHistoryTurn") {
    const req = parseLoadHistoryTurnRequest(request);
    return trackPageRead(() => loadThreadHistoryTurn(view, req.turnId));
  }
  return undefined;
}
