/**
 * 会话内搜索控制器 Hook：
 * - 统一管理搜索浮窗开关、CJK IME 组合输入守卫、模型层命中列表与当前索引；
 * - 按聚焦项驱动 `ChatVirtualUiState.setSearchReveal` 级联展开折叠整轮、过程组、推理块与长气泡，
 *   切换离开或关闭搜索时自动收起仅由搜索临时展开的区块，恢复原阅读态；
 * - Phase 2：当长会话仍有未加载历史（`hasMore`）时，后台通过 `session/findInHistory` 检索更早轮次，
 *   并在跨边界导航或点击「直达」时通过 `session/loadHistoryTurn` + `loadThrough(seq)` 无缝拉取并精准定位；
 * - 协调 `@tanstack/react-virtual` 行挂载、DOM Range 定位、`CSS.highlights` 双级高亮与滚动居中；
 * - 提供焦点域路由的 `Cmd/Ctrl+F`、`Cmd/Ctrl+G` / `F3`、`Esc` 快捷键响应，避免与侧栏文档查找/终端/弹窗冲突。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import type {
  ConversationGroupedView,
  RenderEntry,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import { SessionSeq } from "@deepseek-ai/dsh-session/types";
import type { ChatNodeStore } from "../contract/snapshot.ts";
import type { PendingInput } from "./virtual-rows.ts";
import type { ChatSearchRevealTarget, ChatVirtualUiState } from "./virtual-state-context.tsx";
import {
  clearChatFindHighlights,
  collectChatFindMatches,
  collectDomTextMatches,
  locateMatchRangeInDom,
  scrollMatchRangeIntoView,
  selectedChatFindSeed,
  syncChatFindHighlights,
  type ChatFindMatch,
} from "./chat-find.ts";

/** 输入搜索词时的轻量防抖间隔（ms），避免超长会话高频按键阻塞渲染。 */
const SEARCH_INPUT_DEBOUNCE_MS = 60;
/** 触发后端未加载历史检索的防抖间隔（ms），避免连续打字产生多余请求。 */
const OLDER_HISTORY_SEARCH_DEBOUNCE_MS = 180;
/** 虚拟行及折叠容器挂载后等待 DOM 就绪的最大动画帧重试次数。 */
const MAX_DOM_LOCATE_RETRIES = 6;

export interface OlderHistoryTurnMatch {
  readonly turnId: string;
  readonly matchCount: number;
  readonly snippet: string;
  readonly seq?: number | undefined;
  readonly renderTurn?: number | undefined;
}

export interface OlderHistorySearchResult {
  readonly matches: readonly OlderHistoryTurnMatch[];
  readonly totalMatches: number;
  readonly truncated: boolean;
}

export interface LoadHistoryTurnResult {
  readonly loaded: boolean;
  readonly seq?: number | undefined;
  readonly renderTurn?: number | undefined;
}

export type FindInHistoryFetcher = (
  params: {
    readonly sessionId: string;
    readonly query: string;
    readonly matchCase: boolean;
    readonly beforeSeq?: number | undefined;
  },
  signal: AbortSignal,
) => Promise<OlderHistorySearchResult>;

export type LoadHistoryTurnFetcher = (params: {
  readonly sessionId: string;
  readonly turnId: string;
}) => Promise<LoadHistoryTurnResult>;

export interface UseChatFindOptions {
  readonly sessionId: string;
  readonly entries: readonly RenderEntry[];
  readonly groupedView: ConversationGroupedView<"chat"> | undefined;
  readonly nodeStore: ChatNodeStore;
  readonly pendingInputs: readonly PendingInput[];
  /** 用于感知虚拟列表行集或挂载范围变化，从而刷新可视区高亮。 */
  readonly visibleRangeSignature: string;
  readonly headerInset: number;
  readonly hasMore: boolean;
  readonly firstSeq: number | null;
  readonly loadThrough: (seq: SessionSeq) => Promise<void>;
  readonly virtualUiState: ChatVirtualUiState;
  readonly frameRef: RefObject<HTMLDivElement | null>;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly columnRef: RefObject<HTMLDivElement | null>;
  readonly revealRowByKey: (rowKey: string, align?: "start" | "center") => boolean;
  /** 可选注入，便于测试环境替换真实网络请求。 */
  readonly findInHistory?: FindInHistoryFetcher | undefined;
  readonly loadHistoryTurn?: LoadHistoryTurnFetcher | undefined;
}

export interface ChatFindController {
  readonly open: boolean;
  readonly query: string;
  readonly matchCase: boolean;
  /** 已加载窗口内的命中数。 */
  readonly localMatchCount: number;
  /** 全局总命中数（未加载更早历史命中数 + 已加载命中数）。 */
  readonly matchCount: number;
  /** 全局当前激活序号（0-based；仅当 `localMatchCount > 0` 时有效）。 */
  readonly activeIndex: number;
  readonly truncated: boolean;
  /** 未加载更早历史中的命中总数。 */
  readonly olderMatchCount: number;
  /** 是否正在后台检索未加载更早历史。 */
  readonly searchingOlder: boolean;
  /** 后台检索是否不可用（降级回普通“加载更早”按钮）。 */
  readonly olderSearchFailed: boolean;
  /** 是否正在加载并直达某个未加载更早命中轮次。 */
  readonly jumpingOlder: boolean;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly openFind: () => void;
  readonly closeFind: () => void;
  readonly setQuery: (value: string) => void;
  readonly setComposing: (composing: boolean, committedValue?: string) => void;
  readonly toggleMatchCase: () => void;
  readonly nextMatch: () => void;
  readonly prevMatch: () => void;
  readonly jumpToOlderMatch: () => void;
}

interface PendingOlderJump {
  readonly query: string;
  readonly matchCase: boolean;
  readonly direction: "next" | "prev";
  readonly renderTurn?: number | undefined;
  readonly prevLocalCount: number;
}

/** 生成与前端 RPC 协议兼容的唯一请求 ID。 */
function nextRpcId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `chat-find-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** 通过同源 `/api/session/findInHistory` RPC 检索当前会话未加载的更早历史。 */
async function defaultFindInHistory(
  params: {
    readonly sessionId: string;
    readonly query: string;
    readonly matchCase: boolean;
    readonly beforeSeq?: number | undefined;
  },
  signal: AbortSignal,
): Promise<OlderHistorySearchResult> {
  const response = await fetch("api/session/findInHistory", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    signal,
    body: JSON.stringify({
      type: "client-request",
      rpcId: nextRpcId(),
      method: "session/findInHistory",
      payload: {
        args: {
          request: {
            sessionId: params.sessionId,
            query: params.query,
            matchCase: params.matchCase,
            ...(params.beforeSeq === undefined ? {} : { beforeSeq: params.beforeSeq }),
          },
        },
      },
    }),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const envelope = (await response.json()) as {
    result?:
      | { ok: true; value?: Partial<OlderHistorySearchResult> }
      | { ok: false; error?: { message?: string } };
  };
  if (!envelope.result || !envelope.result.ok) {
    throw new Error(envelope.result?.error?.message ?? "History search failed");
  }
  const value = envelope.result.value;
  const rawMatches = Array.isArray(value?.matches) ? value.matches : [];
  const matches: OlderHistoryTurnMatch[] = rawMatches.filter(
    (item): item is OlderHistoryTurnMatch =>
      typeof item?.turnId === "string" &&
      typeof item?.matchCount === "number" &&
      item.matchCount > 0,
  );
  const totalMatches =
    typeof value?.totalMatches === "number"
      ? value.totalMatches
      : matches.reduce((sum, item) => sum + item.matchCount, 0);
  return {
    matches,
    totalMatches,
    truncated: value?.truncated === true,
  };
}

/** 通过同源 `/api/session/loadHistoryTurn` RPC 将目标轮次加载进服务端日志并取回锚点 seq。 */
async function defaultLoadHistoryTurn(params: {
  readonly sessionId: string;
  readonly turnId: string;
}): Promise<LoadHistoryTurnResult> {
  const response = await fetch("api/session/loadHistoryTurn", {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId: nextRpcId(),
      method: "session/loadHistoryTurn",
      payload: {
        args: {
          request: {
            sessionId: params.sessionId,
            turnId: params.turnId,
          },
        },
      },
    }),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  const envelope = (await response.json()) as {
    result?:
      | { ok: true; value?: Partial<LoadHistoryTurnResult> }
      | { ok: false; error?: { message?: string } };
  };
  if (!envelope.result || !envelope.result.ok) {
    throw new Error(envelope.result?.error?.message ?? "Load history turn failed");
  }
  const value = envelope.result.value;
  return {
    loaded: value?.loaded === true,
    ...(typeof value?.seq === "number" ? { seq: value.seq } : {}),
    ...(typeof value?.renderTurn === "number" ? { renderTurn: value.renderTurn } : {}),
  };
}

/**
 * 判断当前 `Cmd/Ctrl+F` 按键是否应由该 `ChatView` 实例承接：
 * - 若焦点位于侧边栏文档预览、浮动面板、终端或模态弹窗内，交由对应表面处理；
 * - 若处于多栏分屏模式，仅焦点所在分屏（或被标记为 `data-split-focused="true"` 的分屏）响应。
 */
export function shouldHandleChatFindShortcut(
  frame: HTMLElement | null,
  activeElement: Element | null,
): boolean {
  if (frame === null || !frame.isConnected) return false;
  if (frame.closest("[hidden]") !== null) return false;

  if (activeElement !== null) {
    if (
      activeElement.closest(
        '[data-shortcut-modal], [role="dialog"], [aria-modal="true"], [data-dockkit-pane], [data-dockkit-float], .xterm',
      ) !== null
    ) {
      return false;
    }
    const ownSplitPane = frame.closest<HTMLElement>('[data-split-pane="true"]');
    const activeSplitPane = activeElement.closest<HTMLElement>('[data-split-pane="true"]');
    if (activeSplitPane !== null && ownSplitPane !== null && activeSplitPane !== ownSplitPane) {
      return false;
    }
    if (
      ownSplitPane !== null &&
      activeSplitPane === null &&
      ownSplitPane.getAttribute("data-split-focused") === "false"
    ) {
      return false;
    }
    const ownConversationRoot = frame.closest("[data-conversation-root]");
    if (
      ownConversationRoot !== null &&
      !ownConversationRoot.contains(activeElement) &&
      activeElement !== document.body &&
      activeElement !== document.documentElement
    ) {
      const activeMainPanel = activeElement.closest("[data-main-panel], [data-settings-page]");
      if (activeMainPanel !== null) return false;
    }
  } else {
    const ownSplitPane = frame.closest<HTMLElement>('[data-split-pane="true"]');
    if (ownSplitPane !== null && ownSplitPane.getAttribute("data-split-focused") === "false") {
      return false;
    }
  }

  if (
    typeof document !== "undefined" &&
    document.querySelector('[data-shortcut-modal], [role="dialog"][aria-modal="true"]') !== null
  ) {
    return false;
  }

  return true;
}

/** 将一条搜索命中转换为 `ChatVirtualUiState` 所需的临时展开目标。 */
function revealTargetForMatch(match: ChatFindMatch | undefined): ChatSearchRevealTarget | null {
  if (match === undefined) return null;
  const hasTurn = match.turnToExpand !== undefined;
  const hasGroup = match.groupKey !== undefined;
  const hasReasoning = match.nodeKey !== undefined && match.reasoningBlockIndex !== undefined;
  const hasBubble = match.bubbleKey !== undefined;
  if (!hasTurn && !hasGroup && !hasReasoning && !hasBubble) return null;
  return {
    ...(hasTurn ? { turn: match.turnToExpand } : {}),
    ...(hasGroup ? { groupKey: match.groupKey } : {}),
    ...(hasReasoning
      ? { nodeKey: match.nodeKey, reasoningBlockIndex: match.reasoningBlockIndex }
      : {}),
    ...(hasBubble ? { bubbleKey: match.bubbleKey } : {}),
  };
}

/**
 * 在新加载进来的本地命中列表中定位目标轮次对应的索引：
 * - 向上跨页（`prev`）落在目标轮次的最后一处命中；
 * - 向下跨页或直接跳转（`next`）落在目标轮次的第一处命中。
 */
export function resolveLoadedTurnMatchIndex(
  matches: readonly ChatFindMatch[],
  renderTurn: number | undefined,
  direction: "next" | "prev",
  addedPrefixCount: number,
): number {
  if (matches.length === 0) return 0;
  if (renderTurn !== undefined) {
    if (direction === "prev") {
      for (let i = matches.length - 1; i >= 0; i -= 1) {
        if (matches[i]?.turn === renderTurn) return i;
      }
    } else {
      for (let i = 0; i < matches.length; i += 1) {
        if (matches[i]?.turn === renderTurn) return i;
      }
    }
  }
  if (addedPrefixCount > 0) {
    return direction === "prev" ? Math.min(addedPrefixCount - 1, matches.length - 1) : 0;
  }
  return 0;
}

const EMPTY_OLDER_RESULT: OlderHistorySearchResult = {
  matches: [],
  totalMatches: 0,
  truncated: false,
};

/**
 * 主会话视图的页内搜索 Hook（含 Phase 2 超长会话未加载历史直达）。
 */
export function useChatFind({
  sessionId,
  entries,
  groupedView,
  nodeStore,
  pendingInputs,
  visibleRangeSignature,
  headerInset,
  hasMore,
  firstSeq,
  loadThrough,
  virtualUiState,
  frameRef,
  scrollRef,
  columnRef,
  revealRowByKey,
  findInHistory = defaultFindInHistory,
  loadHistoryTurn = defaultLoadHistoryTurn,
}: UseChatFindOptions): ChatFindController {
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState("");
  const [committedQuery, setCommittedQuery] = useState("");
  const [matchCase, setMatchCase] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [navTick, setNavTick] = useState(0);

  // Phase 2：未加载更早历史检索与直达跳转状态。
  const [olderResult, setOlderResult] = useState<OlderHistorySearchResult>(EMPTY_OLDER_RESULT);
  const [searchingOlder, setSearchingOlder] = useState(false);
  const [olderSearchFailed, setOlderSearchFailed] = useState(false);
  const [jumpingOlder, setJumpingOlder] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const ownerRef = useRef<object>({});
  const composingRef = useRef(false);
  const navTickRef = useRef(0);
  const pendingScrollTickRef = useRef<number | null>(null);
  const debounceTimerRef = useRef<number | null>(null);
  const jumpGenRef = useRef(0);
  const pendingJumpRef = useRef<PendingOlderJump | null>(null);
  const prevFirstSeqRef = useRef<number | null>(firstSeq);
  const prevLocalCountRef = useRef(0);

  /** 预约一次与下一次状态提交对齐的滚动定位，避免过渡帧提前消费滚动意图。 */
  const requestScrollNav = useCallback(() => {
    const nextTick = ++navTickRef.current;
    pendingScrollTickRef.current = nextTick;
    setNavTick(nextTick);
  }, []);

  const focusInput = useCallback(() => {
    requestAnimationFrame(() => {
      const input = inputRef.current;
      if (input === null) return;
      input.focus({ preventScroll: true });
      input.select();
    });
  }, []);

  const cancelDebounce = useCallback(() => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
  }, []);

  const resetOlderState = useCallback(() => {
    jumpGenRef.current += 1;
    pendingJumpRef.current = null;
    setOlderResult(EMPTY_OLDER_RESULT);
    setSearchingOlder(false);
    setOlderSearchFailed(false);
    setJumpingOlder(false);
  }, []);

  const commitQueryNow = useCallback(
    (next: string) => {
      cancelDebounce();
      pendingJumpRef.current = null;
      setCommittedQuery(next);
      setActiveIndex(0);
      if (next.length > 0) {
        requestScrollNav();
      } else {
        pendingScrollTickRef.current = null;
      }
    },
    [cancelDebounce, requestScrollNav],
  );

  const openFind = useCallback(() => {
    const seed = selectedChatFindSeed(columnRef.current);
    if (seed !== undefined) {
      setQueryState(seed);
      commitQueryNow(seed);
    } else if (query.length > 0) {
      requestScrollNav();
    }
    setOpen(true);
    focusInput();
  }, [columnRef, commitQueryNow, focusInput, query, requestScrollNav]);

  const closeFind = useCallback(() => {
    cancelDebounce();
    composingRef.current = false;
    setOpen(false);
    pendingScrollTickRef.current = null;
    resetOlderState();
    // 立即回收所有搜索临时展开的整轮、过程组、思考块与长气泡，回到原阅读态。
    virtualUiState.setSearchReveal(null);
    clearChatFindHighlights(ownerRef.current);
  }, [cancelDebounce, resetOlderState, virtualUiState]);

  const setQuery = useCallback(
    (value: string) => {
      setQueryState(value);
      if (composingRef.current) return;
      cancelDebounce();
      pendingJumpRef.current = null;
      if (value.length === 0) {
        setCommittedQuery("");
        setActiveIndex(0);
        pendingScrollTickRef.current = null;
        setOlderResult(EMPTY_OLDER_RESULT);
        setSearchingOlder(false);
        setOlderSearchFailed(false);
        return;
      }
      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        setCommittedQuery(value);
        setActiveIndex(0);
        requestScrollNav();
      }, SEARCH_INPUT_DEBOUNCE_MS);
    },
    [cancelDebounce, requestScrollNav],
  );

  const setComposing = useCallback(
    (composing: boolean, committedValue?: string) => {
      composingRef.current = composing;
      if (!composing && committedValue !== undefined) {
        setQueryState(committedValue);
        commitQueryNow(committedValue);
      }
    },
    [commitQueryNow],
  );

  const toggleMatchCase = useCallback(() => {
    pendingJumpRef.current = null;
    setMatchCase((prev) => !prev);
    setActiveIndex(0);
    requestScrollNav();
  }, [requestScrollNav]);

  // 切换会话时彻底重置搜索状态与高亮，避免残留上一个会话的搜索词或临时展开。
  useEffect(() => {
    cancelDebounce();
    composingRef.current = false;
    setOpen(false);
    setQueryState("");
    setCommittedQuery("");
    setActiveIndex(0);
    pendingScrollTickRef.current = null;
    resetOlderState();
    virtualUiState.setSearchReveal(null);
    clearChatFindHighlights(ownerRef.current);
  }, [cancelDebounce, resetOlderState, sessionId, virtualUiState]);

  // 组件卸载时释放定时器、高亮和临时展开态。
  useEffect(() => {
    const owner = ownerRef.current;
    return () => {
      cancelDebounce();
      clearChatFindHighlights(owner);
      virtualUiState.setSearchReveal(null);
    };
  }, [cancelDebounce, virtualUiState]);

  // 模型层全量检索当前已加载窗口（覆盖未挂载的虚拟行及被折叠的整轮/过程组/推理块）。
  const searchResult = useMemo(() => {
    if (!open || committedQuery.length === 0) {
      return { matches: [] as readonly ChatFindMatch[], truncated: false };
    }
    return collectChatFindMatches({
      entries,
      groupedView,
      nodeStore,
      pendingInputs,
      query: committedQuery,
      matchCase,
    });
  }, [open, committedQuery, matchCase, entries, groupedView, nodeStore, pendingInputs]);

  const matches = searchResult.matches;
  const localMatchCount = matches.length;

  // Phase 2：当存在更早未加载历史时，防抖发起后端单会话历史只读检索。
  useEffect(() => {
    if (!open || committedQuery.length === 0 || !hasMore) {
      setOlderResult(EMPTY_OLDER_RESULT);
      setSearchingOlder(false);
      setOlderSearchFailed(false);
      return undefined;
    }

    const controller = new AbortController();
    setSearchingOlder(true);
    setOlderSearchFailed(false);

    const timer = window.setTimeout(() => {
      void findInHistory(
        {
          sessionId,
          query: committedQuery,
          matchCase,
          beforeSeq: firstSeq ?? undefined,
        },
        controller.signal,
      )
        .then((res) => {
          if (controller.signal.aborted) return;
          setOlderResult(res);
          setSearchingOlder(false);
          setOlderSearchFailed(false);
        })
        .catch(() => {
          if (controller.signal.aborted) return;
          setOlderResult(EMPTY_OLDER_RESULT);
          setSearchingOlder(false);
          setOlderSearchFailed(true);
        });
    }, OLDER_HISTORY_SEARCH_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, committedQuery, matchCase, hasMore, firstSeq, sessionId, findInHistory]);

  // 监测历史向前 prepend：
  // 1. 若有正在进行的直达跳转，精准落到新加载的目标轮次命中项；
  // 2. 否则是用户手动点击「加载更早」，平移 activeIndex 保持视觉焦点不跑偏。
  useLayoutEffect(() => {
    const prevSeq = prevFirstSeqRef.current;
    const prevCount = prevLocalCountRef.current;
    prevFirstSeqRef.current = firstSeq;
    prevLocalCountRef.current = localMatchCount;

    const pending = pendingJumpRef.current;
    if (
      pending !== null &&
      pending.query === committedQuery &&
      pending.matchCase === matchCase &&
      localMatchCount > 0 &&
      (pending.renderTurn !== undefined
        ? matches.some((m) => m.turn === pending.renderTurn)
        : localMatchCount > pending.prevLocalCount)
    ) {
      const addedPrefix = Math.max(0, localMatchCount - pending.prevLocalCount);
      const targetIdx = resolveLoadedTurnMatchIndex(
        matches,
        pending.renderTurn,
        pending.direction,
        addedPrefix,
      );
      pendingJumpRef.current = null;
      setJumpingOlder(false);
      setActiveIndex(targetIdx);
      requestScrollNav();
      return;
    }

    if (
      open &&
      committedQuery.length > 0 &&
      prevSeq !== null &&
      firstSeq !== null &&
      firstSeq < prevSeq &&
      localMatchCount > prevCount &&
      prevCount > 0
    ) {
      const delta = localMatchCount - prevCount;
      setActiveIndex((current) => Math.min(current + delta, localMatchCount - 1));
    }
  }, [committedQuery, firstSeq, localMatchCount, matchCase, matches, open, requestScrollNav]);

  const clampedActiveIndex = localMatchCount === 0 ? 0 : Math.min(activeIndex, localMatchCount - 1);
  const activeMatch = localMatchCount === 0 ? undefined : matches[clampedActiveIndex];

  useEffect(() => {
    if (activeIndex !== clampedActiveIndex) {
      setActiveIndex(clampedActiveIndex);
    }
  }, [activeIndex, clampedActiveIndex]);

  // 触发未加载更早命中轮次的按需加载与直达跳转。
  const triggerJumpToOlderTurn = useCallback(
    (target: OlderHistoryTurnMatch, direction: "next" | "prev") => {
      if (jumpingOlder) return;
      const gen = ++jumpGenRef.current;
      const snapshotQuery = committedQuery;
      const snapshotMatchCase = matchCase;
      const snapshotLocalCount = localMatchCount;
      setJumpingOlder(true);

      void (async () => {
        try {
          let seq = target.seq;
          let renderTurn = target.renderTurn;
          if (seq === undefined) {
            const loaded = await loadHistoryTurn({ sessionId, turnId: target.turnId });
            if (jumpGenRef.current !== gen) return;
            if (!loaded.loaded || loaded.seq === undefined) {
              setJumpingOlder(false);
              return;
            }
            seq = loaded.seq;
            renderTurn = loaded.renderTurn;
          }
          if (jumpGenRef.current !== gen) return;
          pendingJumpRef.current = {
            query: snapshotQuery,
            matchCase: snapshotMatchCase,
            direction,
            renderTurn,
            prevLocalCount: snapshotLocalCount,
          };
          await loadThrough(SessionSeq(seq));
          if (jumpGenRef.current !== gen) return;
          // 若新数据已提交但因特殊原因未命中 renderTurn，兜底解除 loading 状态。
          requestAnimationFrame(() => {
            if (jumpGenRef.current === gen && pendingJumpRef.current !== null) {
              pendingJumpRef.current = null;
              setJumpingOlder(false);
            }
          });
        } catch {
          if (jumpGenRef.current === gen) {
            pendingJumpRef.current = null;
            setJumpingOlder(false);
          }
        }
      })();
    },
    [
      committedQuery,
      jumpingOlder,
      loadHistoryTurn,
      loadThrough,
      localMatchCount,
      matchCase,
      sessionId,
    ],
  );

  const jumpToOlderMatch = useCallback(() => {
    const target = olderResult.matches.at(-1);
    if (target === undefined) return;
    triggerJumpToOlderTurn(target, "prev");
  }, [olderResult.matches, triggerJumpToOlderTurn]);

  const nextMatch = useCallback(() => {
    if (jumpingOlder) return;
    if (localMatchCount === 0) {
      const oldest = olderResult.matches[0];
      if (oldest !== undefined) triggerJumpToOlderTurn(oldest, "next");
      return;
    }
    // 已到已加载窗口末尾且更早历史还有结果：无缝回绕直达最早的未加载轮次。
    if (clampedActiveIndex >= localMatchCount - 1 && olderResult.matches.length > 0) {
      const oldest = olderResult.matches[0]!;
      triggerJumpToOlderTurn(oldest, "next");
      return;
    }
    setActiveIndex((current) => (current + 1) % localMatchCount);
    requestScrollNav();
  }, [
    clampedActiveIndex,
    jumpingOlder,
    localMatchCount,
    olderResult.matches,
    requestScrollNav,
    triggerJumpToOlderTurn,
  ]);

  const prevMatch = useCallback(() => {
    if (jumpingOlder) return;
    if (localMatchCount === 0) {
      const newestOlder = olderResult.matches.at(-1);
      if (newestOlder !== undefined) triggerJumpToOlderTurn(newestOlder, "prev");
      return;
    }
    // 已到已加载窗口开头且更早历史还有结果：向上跨页直达紧挨前方的未加载轮次。
    if (clampedActiveIndex <= 0 && olderResult.matches.length > 0) {
      const newestOlder = olderResult.matches.at(-1)!;
      triggerJumpToOlderTurn(newestOlder, "prev");
      return;
    }
    setActiveIndex((current) => (current - 1 + localMatchCount) % localMatchCount);
    requestScrollNav();
  }, [
    clampedActiveIndex,
    jumpingOlder,
    localMatchCount,
    olderResult.matches,
    requestScrollNav,
    triggerJumpToOlderTurn,
  ]);

  // 根据当前聚焦命中项同步临时展开态；移出折叠块或清空搜索词时自动收起。
  useLayoutEffect(() => {
    if (pendingScrollTickRef.current !== null && navTick < pendingScrollTickRef.current) {
      return;
    }
    if (!open || activeMatch === undefined) {
      virtualUiState.setSearchReveal(null);
      return;
    }
    virtualUiState.setSearchReveal(revealTargetForMatch(activeMatch));
  }, [open, activeMatch, navTick, virtualUiState]);

  // 将目标虚拟行滚入挂载窗口，并等待折叠区与 Markdown 就绪后定位精确 Range 与双级高亮。
  useLayoutEffect(() => {
    if (!open || committedQuery.length === 0) {
      clearChatFindHighlights(ownerRef.current);
      pendingScrollTickRef.current = null;
      return undefined;
    }
    // 跳过尚未提交最新导航目标的过渡帧，防止旧 activeMatch 提前消费本次滚动请求。
    if (pendingScrollTickRef.current !== null && navTick < pendingScrollTickRef.current) {
      return undefined;
    }
    if (activeMatch === undefined) {
      clearChatFindHighlights(ownerRef.current);
      pendingScrollTickRef.current = null;
      return undefined;
    }

    const isScrollPending = (): boolean =>
      pendingScrollTickRef.current !== null && navTick >= pendingScrollTickRef.current;

    let rowRevealed = false;
    if (isScrollPending()) {
      rowRevealed = revealRowByKey(activeMatch.rowKey, "center");
    }

    let cancelled = false;
    let rafId: number | null = null;
    let attempts = 0;

    const syncDom = (): void => {
      if (cancelled) return;
      const columnEl = columnRef.current;
      if (columnEl === null) return;

      // 折叠轮次刚由 `setSearchReveal` 展开时，首帧虚拟行尚未重建，待行集就绪后补一次定位；
      // 跨分页刚挂载未测量行时允许第 2 帧基于实测高度再收敛一次。
      if (attempts > 0 && isScrollPending() && (!rowRevealed || attempts === 2)) {
        rowRevealed = revealRowByKey(activeMatch.rowKey, "center");
      }

      const allRanges = collectDomTextMatches(columnEl, committedQuery, matchCase);
      const activeRange = locateMatchRangeInDom(columnEl, activeMatch, committedQuery, matchCase);
      syncChatFindHighlights(ownerRef.current, allRanges, activeRange);

      if (activeRange !== undefined) {
        if (isScrollPending()) {
          pendingScrollTickRef.current = null;
          scrollMatchRangeIntoView(activeRange, scrollRef.current, headerInset);
        }
        return;
      }

      if (attempts < MAX_DOM_LOCATE_RETRIES) {
        attempts += 1;
        rafId = requestAnimationFrame(syncDom);
      } else if (isScrollPending()) {
        pendingScrollTickRef.current = null;
      }
    };

    syncDom();

    return () => {
      cancelled = true;
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [
    open,
    committedQuery,
    matchCase,
    activeMatch,
    navTick,
    visibleRangeSignature,
    headerInset,
    columnRef,
    scrollRef,
    revealRowByKey,
  ]);

  // 搜索栏打开时，监听可视列内异步 DOM 变化（如 Shiki 语法高亮或流式更新），保持高亮同步。
  useEffect(() => {
    if (!open || committedQuery.length === 0) return undefined;
    const columnEl = columnRef.current;
    if (columnEl === null || typeof MutationObserver === "undefined") return undefined;
    let rafId: number | null = null;
    const observer = new MutationObserver(() => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const currentColumn = columnRef.current;
        if (currentColumn === null) return;
        const allRanges = collectDomTextMatches(currentColumn, committedQuery, matchCase);
        const activeRange =
          activeMatch === undefined
            ? undefined
            : locateMatchRangeInDom(currentColumn, activeMatch, committedQuery, matchCase);
        syncChatFindHighlights(ownerRef.current, allRanges, activeRange);
      });
    });
    observer.observe(columnEl, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [open, committedQuery, matchCase, activeMatch, columnRef]);

  // 绑定焦点域快捷键：Cmd/Ctrl+F 唤出，Cmd/Ctrl+G / F3 跳转，Esc 关闭。
  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const platformSource =
      typeof navigator !== "undefined"
        ? `${navigator.platform ?? ""} ${navigator.userAgent ?? ""}`
        : "";
    const isMac = /Mac|iPhone|iPad|iPod/iu.test(platformSource);

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing) return;
      const primary = isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const activeEl = document.activeElement;

      if (primary && !event.altKey && !event.shiftKey && event.code === "KeyF") {
        if (!shouldHandleChatFindShortcut(frameRef.current, activeEl)) return;
        event.preventDefault();
        event.stopPropagation();
        openFind();
        return;
      }

      if (!open) return;

      if (event.key === "Escape") {
        if (!shouldHandleChatFindShortcut(frameRef.current, activeEl)) return;
        event.preventDefault();
        event.stopPropagation();
        closeFind();
        return;
      }

      if (
        (primary && !event.altKey && event.code === "KeyG") ||
        (!primary && !event.altKey && !event.ctrlKey && !event.metaKey && event.key === "F3")
      ) {
        if (!shouldHandleChatFindShortcut(frameRef.current, activeEl)) return;
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) prevMatch();
        else nextMatch();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [closeFind, frameRef, nextMatch, open, openFind, prevMatch]);

  const olderMatchCount = olderResult.totalMatches;
  const totalMatchCount = olderMatchCount + localMatchCount;
  const globalActiveIndex = localMatchCount > 0 ? olderMatchCount + clampedActiveIndex : 0;

  return {
    open,
    query,
    matchCase,
    localMatchCount,
    matchCount: totalMatchCount,
    activeIndex: globalActiveIndex,
    truncated: searchResult.truncated || olderResult.truncated,
    olderMatchCount,
    searchingOlder,
    olderSearchFailed,
    jumpingOlder,
    inputRef,
    openFind,
    closeFind,
    setQuery,
    setComposing,
    toggleMatchCase,
    nextMatch,
    prevMatch,
    jumpToOlderMatch,
  };
}
