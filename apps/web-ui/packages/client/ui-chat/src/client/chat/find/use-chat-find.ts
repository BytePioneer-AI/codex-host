/**
 * 会话内搜索控制器 Hook：
 * - 已加载窗口（含未挂载虚拟行、折叠已完成轮次、过程组、思考正文与工具摘要）走本地模型层瞬时检索；
 * - 未加载更早分页历史（`hasMore === true`）防抖调用 `session/findIn` 补齐 `seq < firstSeq` 命中，
 *   仅在主动导航到未加载条目时按需触发 `loadThrough(seq)`；
 * - 借助 `ChatVirtualUiState.setSearchReveal` 瞬态展开折叠块，切离或关闭搜索时自动收起恢复原阅读态；
 * - 同步承接全局搜索（`Cmd+K`）发出的跨会话消息直跳事件（`CHAT_MESSAGE_JUMP_EVENT`）。
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { RefObject } from "react";
import type {
  ConversationGroupedView,
  RenderEntry,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { SessionId, SessionSeq } from "@deepseek-ai/dsh-session";
import type { ChatNodeStore } from "../../contract/snapshot.ts";
import type { PendingInput } from "../virtual-rows.ts";
import type { ChatVirtualUiState } from "../virtual-state-context.tsx";
import {
  applyFindHighlights,
  clearFindHighlights,
  collectVisibleFindRanges,
  expandCollapsedAncestors,
  expandTransientCodeBlocks,
  findMessageElement,
  findRangesInElement,
  locateLoadedMatchRange,
  resolveLoadedMatchScope,
  scrollRangeIntoViewWithMargin,
  shouldHandleChatFindKeyEvent,
} from "./find-dom.ts";
import {
  collectLoadedChatMatches,
  revealTargetForLoadedMatch,
  type LoadedChatFindMatch,
} from "./find-loaded-model.ts";
import {
  CHAT_MESSAGE_JUMP_EVENT,
  consumeChatMessageJump,
  extractSelectionPrefill,
  fetchSessionFindIn,
  foldFindQuery,
  isFindNextShortcutEvent,
  isFindShortcutEvent,
  needsHistoryLoadForSeq,
  resolveVirtualTarget,
  stepFindIndex,
  type PendingChatMessageJump,
  type RemoteFindMessageHit,
} from "./find-model.ts";

const REMOTE_DEBOUNCE_MS = 150;
const STREAM_REINDEX_THROTTLE_MS = 120;
const JUMP_TRANSIENT_HIGHLIGHT_MS = 2600;
const FIND_SCROLL_TOP_MARGIN_PX = 76;
const MAX_DOM_LOCATE_RETRIES = 6;
const EMPTY_REMOTE_HITS: readonly RemoteFindMessageHit[] = [];

export interface ChatFindRevealTarget {
  readonly seq?: number;
  readonly messageId?: string;
  readonly query?: string;
  readonly snippet?: string;
}

export interface UseChatFindOptions {
  readonly sessionId: SessionId;
  readonly openState: "loading" | "open" | "error";
  readonly hasMore: boolean;
  readonly virtualized?: boolean;
  readonly firstSeq: number | null;
  readonly renderedCount: number;
  readonly renderedKey?: string;
  readonly headerInset?: number;
  readonly entries: readonly RenderEntry[];
  readonly groupedView: ConversationGroupedView<"chat"> | undefined;
  readonly nodeStore: ChatNodeStore;
  readonly pendingInputs?: readonly PendingInput[];
  readonly virtualUiState?: ChatVirtualUiState;
  readonly revealRowByKey?: (rowKey: string, align?: "start" | "center") => boolean;
  readonly scopeRef?: RefObject<HTMLDivElement | null>;
  readonly columnRef: RefObject<HTMLDivElement | null>;
  readonly loadThrough: (seq: SessionSeq) => Promise<void>;
  readonly flushTailHydration: () => void;
  readonly revealTarget?: (target: ChatFindRevealTarget) => boolean;
}

export interface ChatFindState {
  readonly open: boolean;
  readonly query: string;
  readonly activeIndex: number;
  readonly totalMatches: number;
  readonly searching: boolean;
  readonly jumping: boolean;
  readonly error: boolean;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly setQuery: (next: string) => void;
  readonly setComposing: (composing: boolean, committedValue?: string) => void;
  readonly step: (delta: 1 | -1) => void;
  readonly close: () => void;
}

interface PendingUnloadedJump {
  readonly seq: number;
  readonly messageId?: string;
  readonly occurrenceInMessage: number;
  readonly folded: string;
}

/** 判断当前是否为 Apple 平台，用于选择 `Cmd` 或 `Ctrl` 主修饰键。 */
function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/iu.test(navigator.platform || navigator.userAgent);
}

/** 等待下一动画帧，用于让虚拟列表或展开动画先提交 DOM。 */
function waitAnimationFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== "function") return Promise.resolve();
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

/** 轮询动画帧直到目标消息 DOM 挂载完成，供 `Cmd+K` 全局直跳与跨页兜底复用。 */
async function waitForMessageElement(
  columnRef: RefObject<HTMLDivElement | null>,
  target: ChatFindRevealTarget,
  isCancelled: () => boolean,
  maxFrames = 12,
  revealTarget?: (target: ChatFindRevealTarget) => boolean,
): Promise<HTMLElement | null> {
  for (let i = 0; i < maxFrames; i += 1) {
    if (isCancelled()) return null;
    if (i < 3) {
      revealTarget?.(target);
    }
    const container = columnRef.current;
    if (container !== null) {
      const found = findMessageElement(container, target);
      if (found !== null) return found;
    }
    await waitAnimationFrame();
  }
  return null;
}

/** 在新加载进来的本地模型命中中查找与后端分页目标对应的精确索引。 */
function findLoadedMatchForRemoteTarget(
  matches: readonly LoadedChatFindMatch[],
  target: {
    readonly seq: number;
    readonly messageId?: string;
    readonly occurrenceInMessage: number;
  },
): number {
  let occurrenceSeen = 0;
  let firstMatchIndex = -1;
  for (let i = 0; i < matches.length; i += 1) {
    const match = matches[i]!;
    if (match.reasoningBlockIndex !== undefined || match.callId !== undefined) continue;
    const idMatched =
      target.messageId !== undefined &&
      target.messageId.length > 0 &&
      match.messageId === target.messageId;
    const seqMatched = match.seq === target.seq;
    if (!idMatched && !seqMatched) continue;
    if (firstMatchIndex < 0) firstMatchIndex = i;
    if (occurrenceSeen === target.occurrenceInMessage) return i;
    occurrenceSeen += 1;
  }
  return firstMatchIndex;
}

/** 主会话视图的页内查找与全局消息直跳控制器 Hook。 */
export function useChatFind({
  sessionId,
  openState,
  hasMore,
  firstSeq,
  renderedCount,
  renderedKey,
  headerInset = 0,
  entries,
  groupedView,
  nodeStore,
  pendingInputs,
  virtualUiState,
  revealRowByKey,
  scopeRef,
  columnRef,
  loadThrough,
  flushTailHydration,
  revealTarget,
}: UseChatFindOptions): ChatFindState {
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState("");
  const [committedQuery, setCommittedQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [pinnedMatch, setPinnedMatch] = useState<{
    readonly criteriaKey: string;
    readonly matchId: string;
  } | null>(null);
  const [contentRevision, setContentRevision] = useState(0);
  const [navTick, setNavTick] = useState(0);
  const [olderRemoteHits, setOlderRemoteHits] =
    useState<readonly RemoteFindMessageHit[]>(EMPTY_REMOTE_HITS);
  const [searching, setSearching] = useState(false);
  const [jumping, setJumping] = useState(false);
  const [error, setError] = useState(false);

  const highlightOwner = useRef(Symbol("chat-find-instance")).current;
  const jumpHighlightOwner = useRef(Symbol("chat-find-jump")).current;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const composingRef = useRef(false);
  const navTickRef = useRef(0);
  const pendingScrollTickRef = useRef<number | null>(null);
  const transientCodeTogglesRef = useRef<
    Array<{ readonly button: HTMLButtonElement; readonly cleanup: () => void }>
  >([]);
  const programmaticCodeToggleRef = useRef(false);
  const pendingUnloadedJumpRef = useRef<PendingUnloadedJump | null>(null);
  const prevCriteriaRef = useRef<{ readonly sessionId: SessionId; readonly folded: string } | null>(
    null,
  );
  const lastReindexAtRef = useRef(0);
  const requestSeqRef = useRef(0);
  const jumpSeqRef = useRef(0);
  const transientClearTimerRef = useRef<number | undefined>(undefined);

  const openRef = useRef(open);
  openRef.current = open;
  const openStateRef = useRef(openState);
  openStateRef.current = openState;
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;
  const firstSeqRef = useRef(firstSeq);
  firstSeqRef.current = firstSeq;
  const revealTargetRef = useRef(revealTarget);
  revealTargetRef.current = revealTarget;
  const headerInsetRef = useRef(headerInset);
  headerInsetRef.current = headerInset;
  const lastSessionIdRef = useRef(sessionId);

  const scrollTopMarginPx = headerInset + FIND_SCROLL_TOP_MARGIN_PX;

  /** 预约一次与下一次状态提交对齐的滚动定位，避免过渡渲染帧提前消费滚动意图。 */
  const requestScrollNav = useCallback(() => {
    const nextTick = ++navTickRef.current;
    pendingScrollTickRef.current = nextTick;
    setNavTick(nextTick);
  }, []);

  /** 记录由搜索临时展开的代码折叠按钮；一旦用户后续手动点击该按钮即移交手动控制，不再自动收起。 */
  const trackTransientCodeToggles = useCallback((buttons: readonly HTMLButtonElement[]) => {
    for (const button of buttons) {
      if (transientCodeTogglesRef.current.some((entry) => entry.button === button)) continue;
      const onClick = (): void => {
        if (programmaticCodeToggleRef.current) return;
        const idx = transientCodeTogglesRef.current.findIndex((entry) => entry.button === button);
        if (idx >= 0) {
          const [removed] = transientCodeTogglesRef.current.splice(idx, 1);
          removed?.cleanup();
        }
      };
      button.addEventListener("click", onClick, true);
      transientCodeTogglesRef.current.push({
        button,
        cleanup: () => {
          button.removeEventListener("click", onClick, true);
        },
      });
    }
  }, []);

  /** 自动收起仅由搜索临时展开的代码折叠块，恢复原阅读态并保留用户后续手动切换。 */
  const restoreTransientCodeBlocks = useCallback((keep?: HTMLButtonElement | null) => {
    const entries = transientCodeTogglesRef.current;
    if (entries.length === 0) return;
    transientCodeTogglesRef.current = [];
    programmaticCodeToggleRef.current = true;
    try {
      for (const entry of entries) {
        if (entry.button === keep) {
          transientCodeTogglesRef.current.push(entry);
          continue;
        }
        entry.cleanup();
        if (entry.button.isConnected && entry.button.getAttribute("aria-expanded") === "true") {
          entry.button.click();
        }
      }
    } finally {
      programmaticCodeToggleRef.current = false;
    }
  }, []);

  const clearTransientTimer = useCallback(() => {
    if (transientClearTimerRef.current !== undefined && typeof window !== "undefined") {
      window.clearTimeout(transientClearTimerRef.current);
      transientClearTimerRef.current = undefined;
    }
  }, []);

  const close = useCallback(() => {
    requestSeqRef.current += 1;
    jumpSeqRef.current += 1;
    composingRef.current = false;
    pendingScrollTickRef.current = null;
    pendingUnloadedJumpRef.current = null;
    clearTransientTimer();
    restoreTransientCodeBlocks();
    virtualUiState?.setSearchReveal(null);
    clearFindHighlights(highlightOwner);
    clearFindHighlights(jumpHighlightOwner);
    prevCriteriaRef.current = null;
    openRef.current = false;
    setOpen(false);
    setPinnedMatch(null);
    setOlderRemoteHits(EMPTY_REMOTE_HITS);
    setSearching(false);
    setJumping(false);
    setError(false);
    const prevFocus = restoreFocusRef.current;
    restoreFocusRef.current = null;
    if (prevFocus?.isConnected) {
      prevFocus.focus();
    }
  }, [
    clearTransientTimer,
    highlightOwner,
    jumpHighlightOwner,
    restoreTransientCodeBlocks,
    virtualUiState,
  ]);

  // 切换会话时彻底重置搜索状态、高亮与临时展开态。
  useEffect(() => {
    if (lastSessionIdRef.current === sessionId) return;
    lastSessionIdRef.current = sessionId;
    requestSeqRef.current += 1;
    jumpSeqRef.current += 1;
    composingRef.current = false;
    pendingScrollTickRef.current = null;
    pendingUnloadedJumpRef.current = null;
    clearTransientTimer();
    restoreTransientCodeBlocks();
    virtualUiState?.setSearchReveal(null);
    clearFindHighlights(highlightOwner);
    clearFindHighlights(jumpHighlightOwner);
    prevCriteriaRef.current = null;
    openRef.current = false;
    activeIndexRef.current = -1;
    setOpen(false);
    setQueryState("");
    setCommittedQuery("");
    setActiveIndex(-1);
    setPinnedMatch(null);
    setOlderRemoteHits(EMPTY_REMOTE_HITS);
    setSearching(false);
    setJumping(false);
    setError(false);
  }, [
    sessionId,
    clearTransientTimer,
    highlightOwner,
    jumpHighlightOwner,
    restoreTransientCodeBlocks,
    virtualUiState,
  ]);

  // 卸载时清理高亮、定时器与搜索临时展开态。
  useEffect(() => {
    return () => {
      requestSeqRef.current += 1;
      jumpSeqRef.current += 1;
      pendingScrollTickRef.current = null;
      pendingUnloadedJumpRef.current = null;
      clearTransientTimer();
      restoreTransientCodeBlocks();
      virtualUiState?.setSearchReveal(null);
      clearFindHighlights(highlightOwner);
      clearFindHighlights(jumpHighlightOwner);
    };
  }, [
    clearTransientTimer,
    highlightOwner,
    jumpHighlightOwner,
    restoreTransientCodeBlocks,
    virtualUiState,
  ]);

  const foldedQuery = foldFindQuery(committedQuery);
  const criteriaKey = `${sessionId}\0${foldedQuery}`;

  // 仅在搜索打开且存在查询词时订阅节点原地更新，按帧合并并做轻量节流，避免流式输出卡顿。
  useEffect(() => {
    if (!open || foldedQuery.length === 0 || nodeStore.subscribe === undefined) return;
    let pendingTimer: ReturnType<typeof setTimeout> | null = null;
    let pendingRaf: number | null = null;

    const flush = (): void => {
      pendingTimer = null;
      pendingRaf = null;
      lastReindexAtRef.current = Date.now();
      setContentRevision((rev) => rev + 1);
    };

    const scheduleReindex = (): void => {
      if (pendingTimer !== null || pendingRaf !== null) return;
      const elapsed = Date.now() - lastReindexAtRef.current;
      if (elapsed >= STREAM_REINDEX_THROTTLE_MS) {
        if (typeof requestAnimationFrame === "function") {
          pendingRaf = requestAnimationFrame(flush);
        } else {
          pendingTimer = setTimeout(flush, 0);
        }
        return;
      }
      pendingTimer = setTimeout(flush, STREAM_REINDEX_THROTTLE_MS - elapsed);
    };

    const unsubscribe = nodeStore.subscribe(scheduleReindex);
    return () => {
      unsubscribe();
      if (pendingTimer !== null) clearTimeout(pendingTimer);
      if (pendingRaf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(pendingRaf);
      }
    };
  }, [foldedQuery, nodeStore, open]);

  // 模型层同步扫描当前已加载窗口（含未挂载虚拟行、折叠轮次、过程组、思考正文与工具摘要）。
  const loadedMatches = useMemo<readonly LoadedChatFindMatch[]>(() => {
    void contentRevision;
    if (!open || foldedQuery.length === 0) return [];
    lastReindexAtRef.current = Date.now();
    return collectLoadedChatMatches({
      entries,
      groupedView,
      nodeStore,
      pendingInputs,
      query: committedQuery,
    }).matches;
  }, [
    open,
    foldedQuery,
    entries,
    groupedView,
    nodeStore,
    pendingInputs,
    committedQuery,
    contentRevision,
  ]);

  // 过滤后端分页命中，仅保留严格早于当前前端已加载窗口 `firstSeq` 的未加载条目。
  const activeOlderHits = useMemo<readonly RemoteFindMessageHit[]>(() => {
    if (!hasMore || olderRemoteHits.length === 0) return EMPTY_REMOTE_HITS;
    if (firstSeq === null) return olderRemoteHits;
    return olderRemoteHits.filter((hit) => hit.seq < firstSeq);
  }, [firstSeq, hasMore, olderRemoteHits]);

  const olderMatchCount = useMemo(
    () => activeOlderHits.reduce((sum, hit) => sum + hit.matchCount, 0),
    [activeOlderHits],
  );

  const totalMatches = olderMatchCount + loadedMatches.length;

  // 在渲染期纯推导有效索引与当前本地命中：远程更早历史返回令 `olderMatchCount` 增长时，
  // 依据显式 `pinnedMatch` 同步平移索引，杜绝焦点跳变与折叠块闪烁。
  const activePinnedId =
    open &&
    foldedQuery.length > 0 &&
    pinnedMatch !== null &&
    pinnedMatch.criteriaKey === criteriaKey
      ? pinnedMatch.matchId
      : null;
  const pinnedLoadedIndex =
    activePinnedId === null ? -1 : loadedMatches.findIndex((match) => match.id === activePinnedId);
  const effectiveActiveIndex =
    pinnedLoadedIndex >= 0 ? olderMatchCount + pinnedLoadedIndex : activeIndex;

  const activeLoadedMatch: LoadedChatFindMatch | undefined =
    effectiveActiveIndex >= olderMatchCount
      ? loadedMatches[effectiveActiveIndex - olderMatchCount]
      : undefined;

  // 协调搜索词变更、跨分页加载落地与历史前插/流式更新时的焦点稳定。
  useLayoutEffect(() => {
    if (!open) {
      prevCriteriaRef.current = null;
      return;
    }

    const prev = prevCriteriaRef.current;
    const criteriaChanged =
      prev === null || prev.sessionId !== sessionId || prev.folded !== foldedQuery;

    if (criteriaChanged) {
      jumpSeqRef.current += 1;
      prevCriteriaRef.current = { sessionId, folded: foldedQuery };
      pendingUnloadedJumpRef.current = null;
      restoreTransientCodeBlocks();
      setJumping(false);
      setError(false);
      setOlderRemoteHits(EMPTY_REMOTE_HITS);

      if (foldedQuery.length === 0) {
        pendingScrollTickRef.current = null;
        setActiveIndex(-1);
        setPinnedMatch(null);
        virtualUiState?.setSearchReveal(null);
        clearFindHighlights(highlightOwner);
        return;
      }

      if (loadedMatches.length > 0) {
        setActiveIndex(0);
        setPinnedMatch({ criteriaKey, matchId: loadedMatches[0]!.id });
        requestScrollNav();
      } else {
        pendingScrollTickRef.current = null;
        setActiveIndex(-1);
        setPinnedMatch(null);
        virtualUiState?.setSearchReveal(null);
      }
      return;
    }

    if (foldedQuery.length === 0) return;

    const pendingJump = pendingUnloadedJumpRef.current;
    if (pendingJump !== null && pendingJump.folded === foldedQuery) {
      const landedLoadedIdx = findLoadedMatchForRemoteTarget(loadedMatches, pendingJump);
      if (landedLoadedIdx >= 0) {
        pendingUnloadedJumpRef.current = null;
        setJumping(false);
        setPinnedMatch({ criteriaKey, matchId: loadedMatches[landedLoadedIdx]!.id });
        setActiveIndex(olderMatchCount + landedLoadedIdx);
        requestScrollNav();
        return;
      }
    }

    if (pinnedLoadedIndex >= 0) {
      const nextCombinedIdx = olderMatchCount + pinnedLoadedIndex;
      if (nextCombinedIdx !== activeIndexRef.current) {
        setActiveIndex(nextCombinedIdx);
      }
      return;
    }

    if (activePinnedId !== null) {
      const clampedIdx =
        totalMatches > 0 ? Math.min(Math.max(activeIndexRef.current, 0), totalMatches - 1) : -1;
      const fallbackMatch =
        clampedIdx >= olderMatchCount ? loadedMatches[clampedIdx - olderMatchCount] : undefined;
      setPinnedMatch(
        fallbackMatch === undefined ? null : { criteriaKey, matchId: fallbackMatch.id },
      );
      if (clampedIdx !== activeIndexRef.current) {
        setActiveIndex(clampedIdx);
      }
      return;
    }

    // 流式输出首次在当前窗口产出命中时，平滑更新激活索引而不强制抢占滚动位置。
    if (activeIndexRef.current < 0 && loadedMatches.length > 0 && !jumping) {
      setPinnedMatch({ criteriaKey, matchId: loadedMatches[0]!.id });
      setActiveIndex(olderMatchCount);
      return;
    }

    if (activeIndexRef.current >= totalMatches) {
      setActiveIndex(totalMatches > 0 ? totalMatches - 1 : -1);
    }
  }, [
    activePinnedId,
    criteriaKey,
    foldedQuery,
    highlightOwner,
    jumping,
    loadedMatches,
    olderMatchCount,
    open,
    pinnedLoadedIndex,
    requestScrollNav,
    restoreTransientCodeBlocks,
    sessionId,
    totalMatches,
    virtualUiState,
  ]);

  // 当存在更早未加载分页（`hasMore === true`）时，防抖向后端拉取更早历史命中。
  useEffect(() => {
    if (!open || foldedQuery.length === 0 || !hasMore) {
      setOlderRemoteHits(EMPTY_REMOTE_HITS);
      setSearching(false);
      setError(false);
      return;
    }

    const myReqSeq = ++requestSeqRef.current;
    const abort = new AbortController();
    setSearching(true);
    setError(false);

    const timer = window.setTimeout(() => {
      void fetchSessionFindIn(sessionId, committedQuery, abort.signal)
        .then((result) => {
          if (requestSeqRef.current !== myReqSeq || abort.signal.aborted) return;
          const cutSeq = firstSeqRef.current;
          const olderOnly =
            cutSeq === null ? result.items : result.items.filter((item) => item.seq < cutSeq);
          setOlderRemoteHits(olderOnly);
          setSearching(false);
          setError(false);
        })
        .catch((err: unknown) => {
          if (requestSeqRef.current !== myReqSeq || abort.signal.aborted) return;
          if (err instanceof DOMException && err.name === "AbortError") return;
          setOlderRemoteHits(EMPTY_REMOTE_HITS);
          setSearching(false);
          setError(true);
        });
    }, REMOTE_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [committedQuery, foldedQuery, hasMore, open, sessionId]);

  const revealIntentRef = useRef<{
    matchId: string;
    criteria: string;
    nav: number;
    ui: ChatVirtualUiState;
    turnToExpand: number | undefined;
  } | null>(null);
  // 按当前聚焦命中项同步瞬态展开态（整轮 / 过程组 / 思考正文 / 长气泡）；切离或清空时自动收起。
  useLayoutEffect(() => {
    if (virtualUiState === undefined) return;
    if (pendingScrollTickRef.current !== null && navTick < pendingScrollTickRef.current) {
      return;
    }
    if (!open || foldedQuery.length === 0) {
      revealIntentRef.current = null;
      virtualUiState.setSearchReveal(null);
      return;
    }
    if (activeLoadedMatch === undefined) {
      if (!jumping) {
        revealIntentRef.current = null;
        virtualUiState.setSearchReveal(null);
      }
      return;
    }
    const previous = revealIntentRef.current;
    const turnToExpand = activeLoadedMatch.turnToExpand;
    if (
      previous?.matchId === activeLoadedMatch.id &&
      previous.criteria === criteriaKey &&
      previous.nav === navTick &&
      previous.ui === virtualUiState
    ) {
      // A running Turn can become foldable while this same hit remains selected.
      // Add only a newly required ancestor; don't restore a user's cleared reveal.
      if (previous.turnToExpand !== turnToExpand) {
        revealIntentRef.current = { ...previous, turnToExpand };
        if (turnToExpand !== undefined) {
          virtualUiState.setSearchReveal({
            ...virtualUiState.getSearchReveal(),
            turn: turnToExpand,
          });
        }
      }
      return;
    }
    revealIntentRef.current = {
      matchId: activeLoadedMatch.id,
      criteria: criteriaKey,
      nav: navTick,
      ui: virtualUiState,
      turnToExpand,
    };
    virtualUiState.setSearchReveal(revealTargetForLoadedMatch(activeLoadedMatch));
  }, [activeLoadedMatch, criteriaKey, foldedQuery, jumping, navTick, open, virtualUiState]);

  // 揭示目标虚拟行、定位精确 DOM Range、同步双级高亮并执行双层滚动居中。
  useLayoutEffect(() => {
    if (!open || foldedQuery.length === 0) {
      clearFindHighlights(highlightOwner);
      pendingScrollTickRef.current = null;
      return;
    }
    if (pendingScrollTickRef.current !== null && navTick < pendingScrollTickRef.current) {
      return;
    }

    const isScrollPending = (): boolean =>
      pendingScrollTickRef.current !== null && navTick >= pendingScrollTickRef.current;

    if (activeLoadedMatch === undefined) {
      const columnEl = columnRef.current;
      if (columnEl !== null && !jumping) {
        const visibleRanges = collectVisibleFindRanges(columnEl, foldedQuery);
        applyFindHighlights(visibleRanges, null, highlightOwner);
      }
      if (isScrollPending()) {
        pendingScrollTickRef.current = null;
      }
      return;
    }

    let rowRevealed = false;
    if (isScrollPending() && revealRowByKey !== undefined) {
      rowRevealed = revealRowByKey(activeLoadedMatch.rowKey, "center");
    }

    let cancelled = false;
    let rafId: number | null = null;
    let attempts = 0;

    const syncDom = (): void => {
      if (cancelled) return;
      const columnEl = columnRef.current;
      if (columnEl === null) return;

      // 折叠轮次刚由 `setSearchReveal` 展开时，首帧虚拟行尚未重建，待行集就绪后补一次定位；
      // 刚挂载未测量行时允许第 2 帧基于实测高度再对齐一次。
      if (
        attempts > 0 &&
        isScrollPending() &&
        revealRowByKey !== undefined &&
        (!rowRevealed || attempts === 2)
      ) {
        rowRevealed = revealRowByKey(activeLoadedMatch.rowKey, "center");
      }

      const allRanges = collectVisibleFindRanges(columnEl, foldedQuery);
      const matchScope = resolveLoadedMatchScope(columnEl, activeLoadedMatch);
      const hasFoldedCodeInScope =
        matchScope !== null &&
        matchScope.scope.querySelector('button[data-code-fold-toggle][aria-expanded="false"]') !==
          null;
      const activeRange = locateLoadedMatchRange(columnEl, activeLoadedMatch, foldedQuery, {
        strictOccurrence: hasFoldedCodeInScope,
      });

      // 折叠态长代码块仅渲染截断预览，若命中位于折叠区外，需先展开作用域内的折叠代码块再下一帧重定位。
      if (
        activeRange === null &&
        isScrollPending() &&
        hasFoldedCodeInScope &&
        matchScope !== null
      ) {
        const toggledButtons = expandTransientCodeBlocks(matchScope.scope);
        if (toggledButtons.length > 0) {
          trackTransientCodeToggles(toggledButtons);
          if (attempts < MAX_DOM_LOCATE_RETRIES) {
            attempts += 1;
            rafId = requestAnimationFrame(syncDom);
            return;
          }
        }
      }

      if (activeRange !== null) {
        if (isScrollPending()) {
          const toggledButtons = expandTransientCodeBlocks(activeRange.startContainer);
          if (toggledButtons.length > 0) {
            trackTransientCodeToggles(toggledButtons);
            if (attempts < MAX_DOM_LOCATE_RETRIES) {
              attempts += 1;
              rafId = requestAnimationFrame(syncDom);
              return;
            }
          }
          // Only the target code block keeps its temporary expansion.
          const targetCode = activeRange.startContainer.parentElement?.closest(
            "[data-code-block-content]",
          );
          const targetToggle = targetCode?.parentElement?.querySelector<HTMLButtonElement>(
            "button[data-code-fold-toggle]",
          );
          restoreTransientCodeBlocks(targetToggle);
          pendingScrollTickRef.current = null;
          applyFindHighlights(allRanges, activeRange, highlightOwner);
          scrollRangeIntoViewWithMargin(activeRange, scrollTopMarginPx);
          return;
        }
        applyFindHighlights(allRanges, activeRange, highlightOwner);
        return;
      }

      applyFindHighlights(allRanges, null, highlightOwner);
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
    activeLoadedMatch,
    columnRef,
    foldedQuery,
    highlightOwner,
    jumping,
    navTick,
    open,
    renderedCount,
    renderedKey,
    revealRowByKey,
    scrollTopMarginPx,
    trackTransientCodeToggles,
    restoreTransientCodeBlocks,
  ]);

  // 监听可视列内异步 DOM 更新（如 Shiki 语法高亮或流式渲染），保持高亮同步。
  useEffect(() => {
    if (!open || foldedQuery.length === 0) return;
    const columnEl = columnRef.current;
    if (columnEl === null || typeof MutationObserver === "undefined") return;
    let rafId: number | null = null;
    const observer = new MutationObserver(() => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const currentColumn = columnRef.current;
        if (currentColumn === null) return;
        const allRanges = collectVisibleFindRanges(currentColumn, foldedQuery);
        const matchScope =
          activeLoadedMatch === undefined
            ? null
            : resolveLoadedMatchScope(currentColumn, activeLoadedMatch);
        const hasFoldedCodeInScope =
          matchScope !== null &&
          matchScope.scope.querySelector('button[data-code-fold-toggle][aria-expanded="false"]') !==
            null;
        const activeRange =
          activeLoadedMatch === undefined
            ? null
            : locateLoadedMatchRange(currentColumn, activeLoadedMatch, foldedQuery, {
                strictOccurrence: hasFoldedCodeInScope,
              });
        applyFindHighlights(allRanges, activeRange, highlightOwner);
      });
    });
    observer.observe(columnEl, { childList: true, subtree: true, characterData: true });
    return () => {
      observer.disconnect();
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [activeLoadedMatch, columnRef, foldedQuery, highlightOwner, open]);

  const setQuery = useCallback((next: string) => {
    setQueryState(next);
    if (!composingRef.current) {
      setCommittedQuery(next);
    }
  }, []);

  const setComposing = useCallback((composing: boolean, committedValue?: string) => {
    composingRef.current = composing;
    if (!composing && committedValue !== undefined) {
      setQueryState(committedValue);
      setCommittedQuery(committedValue);
    }
  }, []);

  const step = useCallback(
    (delta: 1 | -1) => {
      if (totalMatches <= 0 || jumping) return;
      if (searching && loadedMatches.length === 0) return;

      const nextIndex = stepFindIndex(effectiveActiveIndex, totalMatches, delta);
      if (nextIndex < 0) return;

      if (nextIndex >= olderMatchCount) {
        jumpSeqRef.current += 1;
        const nextMatch = loadedMatches[nextIndex - olderMatchCount];
        const sameScope =
          nextMatch !== undefined &&
          activeLoadedMatch !== undefined &&
          nextMatch.rowKey === activeLoadedMatch.rowKey &&
          nextMatch.flowKey === activeLoadedMatch.flowKey &&
          nextMatch.nodeKey === activeLoadedMatch.nodeKey &&
          nextMatch.reasoningBlockIndex === activeLoadedMatch.reasoningBlockIndex;
        if (!sameScope) {
          restoreTransientCodeBlocks();
        }
        pendingUnloadedJumpRef.current = null;
        setPinnedMatch(nextMatch === undefined ? null : { criteriaKey, matchId: nextMatch.id });
        setActiveIndex(nextIndex);
        requestScrollNav();
        return;
      }

      restoreTransientCodeBlocks();

      const target = resolveVirtualTarget(activeOlderHits, nextIndex);
      if (target === null) return;
      const myJumpSeq = ++jumpSeqRef.current;
      const isCancelled = () => jumpSeqRef.current !== myJumpSeq;
      setPinnedMatch(null);
      setJumping(true);
      pendingUnloadedJumpRef.current = {
        seq: target.seq,
        ...(target.messageId !== undefined ? { messageId: target.messageId } : {}),
        occurrenceInMessage: target.occurrenceInMessage,
        folded: foldedQuery,
      };
      void (async () => {
        try {
          await loadThrough(target.seq as SessionSeq);
        } catch {
          if (!isCancelled()) {
            pendingUnloadedJumpRef.current = null;
            setJumping(false);
          }
          return;
        }
        if (isCancelled()) return;
        await waitAnimationFrame();
        if (isCancelled() || pendingUnloadedJumpRef.current === null) return;
        pendingUnloadedJumpRef.current = null;
        setJumping(false);
        const messageEl = await waitForMessageElement(
          columnRef,
          {
            seq: target.seq,
            ...(target.messageId !== undefined ? { messageId: target.messageId } : {}),
            query: committedQuery,
          },
          isCancelled,
          12,
          revealTargetRef.current,
        );
        if (isCancelled() || messageEl === null) return;
        const toggled = expandTransientCodeBlocks(messageEl);
        if (toggled.length > 0) {
          trackTransientCodeToggles(toggled);
          await waitAnimationFrame();
          if (isCancelled()) return;
        }
        scrollRangeIntoViewWithMargin(
          messageEl,
          headerInsetRef.current + FIND_SCROLL_TOP_MARGIN_PX,
        );
      })();
    },
    [
      activeLoadedMatch,
      activeOlderHits,
      columnRef,
      committedQuery,
      criteriaKey,
      effectiveActiveIndex,
      foldedQuery,
      jumping,
      loadThrough,
      loadedMatches,
      olderMatchCount,
      requestScrollNav,
      restoreTransientCodeBlocks,
      searching,
      totalMatches,
      trackTransientCodeToggles,
    ],
  );

  const stepRef = useRef(step);
  stepRef.current = step;

  // 绑定焦点域快捷键：Cmd/Ctrl+F 唤出，Cmd/Ctrl+G / F3 前后跳转，Esc 关闭。
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const mac = isMacPlatform();

    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (isFindShortcutEvent(event, mac)) {
        if (!shouldHandleChatFindKeyEvent(event, document, scopeRef?.current ?? null, "open")) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();

        if (!openRef.current) {
          restoreFocusRef.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
        }

        const selection = window.getSelection?.();
        const container = columnRef.current;
        if (
          selection !== null &&
          selection !== undefined &&
          !selection.isCollapsed &&
          container !== null &&
          selection.anchorNode !== null &&
          container.contains(selection.anchorNode)
        ) {
          const prefill = extractSelectionPrefill(selection.toString());
          if (prefill !== null) {
            setQueryState(prefill);
            setCommittedQuery(prefill);
          }
        }

        openRef.current = true;
        setOpen(true);
        window.requestAnimationFrame(() => {
          const input = inputRef.current;
          if (input !== null) {
            input.focus();
            input.select();
          }
        });
        return;
      }

      if (!openRef.current) return;
      if (event.isComposing || event.keyCode === 229) return;

      if (event.key === "Escape") {
        if (!shouldHandleChatFindKeyEvent(event, document, scopeRef?.current ?? null, "escape")) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }

      const stepDelta = isFindNextShortcutEvent(event, mac);
      if (stepDelta !== 0) {
        if (!shouldHandleChatFindKeyEvent(event, document, scopeRef?.current ?? null, "open")) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        stepRef.current(stepDelta);
      }
    };

    window.addEventListener("keydown", onKeyDown, false);
    return () => {
      window.removeEventListener("keydown", onKeyDown, false);
    };
  }, [close, columnRef, scopeRef]);

  // 处理全局搜索（Cmd+K）发出的跨会话消息直跳与瞬时高亮。
  const executeMessageJump = useCallback(
    async (jump: PendingChatMessageJump) => {
      if (jump.sessionId !== sessionId) return;
      const myJumpSeq = ++jumpSeqRef.current;
      const isCancelled = () => jumpSeqRef.current !== myJumpSeq;
      clearTransientTimer();
      clearFindHighlights(jumpHighlightOwner);
      setJumping(false);

      let targetSeq = jump.seq;
      let targetMessageId = jump.messageId;

      if (targetSeq === undefined && hasMoreRef.current && jump.query.trim().length > 0) {
        try {
          const abort = new AbortController();
          const found = await fetchSessionFindIn(sessionId, jump.query, abort.signal);
          if (isCancelled()) return;
          const byId =
            targetMessageId !== undefined
              ? found.items.find((item) => item.messageId === targetMessageId)
              : undefined;
          const matched = targetMessageId !== undefined ? byId : found.items[0];
          if (matched !== undefined) {
            targetSeq = matched.seq;
            targetMessageId = matched.messageId ?? targetMessageId;
          }
        } catch {
          // 后端查不到 seq 时回退到当前已加载 DOM 查找。
        }
      }

      if (
        targetSeq !== undefined &&
        needsHistoryLoadForSeq(hasMoreRef.current, firstSeqRef.current, targetSeq)
      ) {
        try {
          await loadThrough(targetSeq as SessionSeq);
        } catch {
          // 历史分页拉取失败时继续尽力定位当前已挂载 DOM。
        }
        if (isCancelled()) return;
      }

      flushTailHydration();
      const messageEl = await waitForMessageElement(
        columnRef,
        {
          ...(targetSeq !== undefined ? { seq: targetSeq } : {}),
          ...(targetMessageId !== undefined ? { messageId: targetMessageId } : {}),
          query: jump.query,
          snippet: jump.snippet,
        },
        isCancelled,
        24,
        revealTargetRef.current,
      );
      if (isCancelled() || messageEl === null) return;

      if (expandCollapsedAncestors(messageEl)) {
        await waitAnimationFrame();
        if (isCancelled()) return;
      }

      const folded = foldFindQuery(jump.query);
      let ranges = folded.length > 0 ? findRangesInElement(messageEl, folded) : [];
      if (ranges.length === 0 && folded.includes(" ")) {
        for (const token of folded.split(" ")) {
          if (token.length === 0) continue;
          const tokenRanges = findRangesInElement(messageEl, token);
          if (tokenRanges.length > 0) {
            ranges = tokenRanges;
            break;
          }
        }
      }

      const primaryRange = ranges[0] ?? null;
      const jumpTopMargin = headerInsetRef.current + FIND_SCROLL_TOP_MARGIN_PX;
      if (primaryRange !== null) {
        applyFindHighlights(ranges, primaryRange, jumpHighlightOwner);
        scrollRangeIntoViewWithMargin(primaryRange, jumpTopMargin);
        transientClearTimerRef.current = window.setTimeout(() => {
          clearFindHighlights(jumpHighlightOwner);
          transientClearTimerRef.current = undefined;
        }, JUMP_TRANSIENT_HIGHLIGHT_MS);
      } else {
        scrollRangeIntoViewWithMargin(messageEl, jumpTopMargin);
      }
    },
    [
      clearTransientTimer,
      columnRef,
      flushTailHydration,
      jumpHighlightOwner,
      loadThrough,
      sessionId,
    ],
  );

  useEffect(() => {
    if (openState !== "open") return;
    const pending = consumeChatMessageJump(sessionId);
    if (pending !== null) {
      void executeMessageJump(pending);
    }
  }, [executeMessageJump, openState, sessionId]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onJump = (event: Event): void => {
      const detail = (event as CustomEvent<PendingChatMessageJump>).detail;
      if (detail === undefined || detail.sessionId !== sessionId) return;
      if (openStateRef.current !== "open") return;
      event.preventDefault();
      consumeChatMessageJump(sessionId);
      void executeMessageJump(detail);
    };
    window.addEventListener(CHAT_MESSAGE_JUMP_EVENT, onJump);
    return () => {
      window.removeEventListener(CHAT_MESSAGE_JUMP_EVENT, onJump);
    };
  }, [executeMessageJump, sessionId]);

  const effectiveSearching = searching && loadedMatches.length === 0;

  return {
    open,
    query,
    activeIndex: effectiveActiveIndex,
    totalMatches,
    searching: effectiveSearching,
    jumping,
    error,
    inputRef,
    setQuery,
    setComposing,
    step,
    close,
  };
}
