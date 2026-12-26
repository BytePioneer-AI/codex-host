import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, RefObject } from "react";
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { SessionId, SessionSeq } from "@deepseek-ai/dsh-session";
import type { ChatViewSlotProps } from "../../contract/slots.ts";
import {
  applyFindHighlights,
  clearFindHighlights,
  collectConversationMatches,
  expandCollapsedAncestors,
  findMessageElement,
  findRangesInElement,
  scrollRangeIntoViewWithMargin,
  shouldHandleChatFindKeyEvent,
  type DomFindMatch,
} from "./find-dom.ts";
import {
  CHAT_MESSAGE_JUMP_EVENT,
  consumeChatMessageJump,
  extractSelectionPrefill,
  fetchSessionFindIn,
  foldFindQuery,
  isFindShortcutEvent,
  needsHistoryLoadForSeq,
  resolveVirtualTarget,
  stepFindIndex,
  type PendingChatMessageJump,
  type RemoteFindMessageHit,
} from "./find-model.ts";
import css from "./ChatFindBar.module.css";

const REMOTE_DEBOUNCE_MS = 150;
const JUMP_TRANSIENT_HIGHLIGHT_MS = 2600;
const FIND_SCROLL_TOP_MARGIN_PX = 76;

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
  readonly step: (delta: 1 | -1) => void;
  readonly close: () => void;
}

function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac|iphone|ipad|ipod/iu.test(navigator.platform || navigator.userAgent);
}

function waitAnimationFrame(): Promise<void> {
  if (typeof requestAnimationFrame !== "function") return Promise.resolve();
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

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

/**
 * Dual-path in-conversation search controller:
 * - Fully loaded sessions (`hasMore === false`): instant in-DOM search with zero RPCs.
 * - Paginated long sessions (`hasMore === true`): debounced `session/findIn` RPC while typing
 *   (never calls `loadThrough` while typing), loading history on demand only when actively
 *   navigating to a match outside the currently loaded window.
 */
export function useChatFind({
  sessionId,
  openState,
  hasMore,
  virtualized = false,
  firstSeq,
  renderedCount,
  renderedKey,
  scopeRef,
  columnRef,
  loadThrough,
  flushTailHydration,
  revealTarget,
}: UseChatFindOptions): ChatFindState {
  const [open, setOpen] = useState(false);
  const [query, setQueryState] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);
  const [totalMatches, setTotalMatches] = useState(0);
  const [searching, setSearching] = useState(false);
  const [jumping, setJumping] = useState(false);
  const [error, setError] = useState(false);

  const highlightOwner = useRef(Symbol("chat-find-instance")).current;
  const jumpHighlightOwner = useRef(Symbol("chat-find-jump")).current;
  const inputRef = useRef<HTMLInputElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const domMatchesRef = useRef<DomFindMatch[]>([]);
  const remoteHitsRef = useRef<readonly RemoteFindMessageHit[]>([]);
  const domFallbackRef = useRef(false);
  const prevSearchCriteriaRef = useRef<{
    readonly sessionId: SessionId;
    readonly folded: string;
    readonly hasMore: boolean;
  } | null>(null);
  const requestSeqRef = useRef(0);
  const jumpSeqRef = useRef(0);
  const transientClearTimerRef = useRef<number | undefined>(undefined);
  const openRef = useRef(open);
  openRef.current = open;
  const openStateRef = useRef(openState);
  openStateRef.current = openState;
  const queryRef = useRef(query);
  queryRef.current = query;
  const activeIndexRef = useRef(activeIndex);
  activeIndexRef.current = activeIndex;
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;
  const useBackendSearch = hasMore || virtualized;
  const useBackendSearchRef = useRef(useBackendSearch);
  useBackendSearchRef.current = useBackendSearch;
  const firstSeqRef = useRef(firstSeq);
  firstSeqRef.current = firstSeq;
  const revealTargetRef = useRef(revealTarget);
  revealTargetRef.current = revealTarget;
  const lastSessionIdRef = useRef(sessionId);
  const lastRenderedKeyRef = useRef(`${renderedCount}:${renderedKey ?? ""}`);

  const clearTransientTimer = useCallback(() => {
    if (transientClearTimerRef.current !== undefined && typeof window !== "undefined") {
      window.clearTimeout(transientClearTimerRef.current);
      transientClearTimerRef.current = undefined;
    }
  }, []);

  const close = useCallback(() => {
    requestSeqRef.current += 1;
    jumpSeqRef.current += 1;
    clearTransientTimer();
    clearFindHighlights(highlightOwner);
    clearFindHighlights(jumpHighlightOwner);
    domMatchesRef.current = [];
    remoteHitsRef.current = [];
    domFallbackRef.current = false;
    prevSearchCriteriaRef.current = null;
    openRef.current = false;
    setOpen(false);
    setSearching(false);
    setJumping(false);
    setError(false);
    const prevFocus = restoreFocusRef.current;
    restoreFocusRef.current = null;
    if (prevFocus?.isConnected) {
      prevFocus.focus();
    }
  }, [clearTransientTimer, highlightOwner, jumpHighlightOwner]);

  // Reset state cleanly when switching sessions.
  useEffect(() => {
    if (lastSessionIdRef.current === sessionId) return;
    lastSessionIdRef.current = sessionId;
    requestSeqRef.current += 1;
    jumpSeqRef.current += 1;
    clearTransientTimer();
    clearFindHighlights(highlightOwner);
    clearFindHighlights(jumpHighlightOwner);
    domMatchesRef.current = [];
    remoteHitsRef.current = [];
    domFallbackRef.current = false;
    prevSearchCriteriaRef.current = null;
    openRef.current = false;
    queryRef.current = "";
    activeIndexRef.current = -1;
    setOpen(false);
    setQueryState("");
    setActiveIndex(-1);
    setTotalMatches(0);
    setSearching(false);
    setJumping(false);
    setError(false);
  }, [sessionId, clearTransientTimer, highlightOwner, jumpHighlightOwner]);

  // Cleanup highlights on unmount.
  useEffect(() => {
    return () => {
      requestSeqRef.current += 1;
      jumpSeqRef.current += 1;
      clearTransientTimer();
      clearFindHighlights(highlightOwner);
      clearFindHighlights(jumpHighlightOwner);
    };
  }, [clearTransientTimer, highlightOwner, jumpHighlightOwner]);

  const highlightVisibleDom = useCallback(
    (
      foldedQuery: string,
      activeTarget?: {
        readonly flatDomIndex?: number;
        readonly seq?: number;
        readonly messageId?: string;
        readonly occurrenceInMessage?: number;
      },
      shouldScroll = false,
    ): DomFindMatch[] => {
      const container = columnRef.current;
      if (container === null || foldedQuery.length === 0) {
        clearFindHighlights(highlightOwner);
        domMatchesRef.current = [];
        return [];
      }
      const matches = collectConversationMatches(container, foldedQuery);
      domMatchesRef.current = matches;
      let activeMatch: DomFindMatch | null = null;
      if (activeTarget?.flatDomIndex !== undefined) {
        activeMatch = matches[activeTarget.flatDomIndex] ?? null;
      } else if (activeTarget !== undefined) {
        const occ = activeTarget.occurrenceInMessage ?? 0;
        activeMatch =
          matches.find(
            (m) =>
              ((activeTarget.messageId !== undefined && m.messageId === activeTarget.messageId) ||
                (activeTarget.seq !== undefined && m.seq === activeTarget.seq)) &&
              m.occurrenceInMessage === occ,
          ) ??
          matches.find(
            (m) =>
              (activeTarget.messageId !== undefined && m.messageId === activeTarget.messageId) ||
              (activeTarget.seq !== undefined && m.seq === activeTarget.seq),
          ) ??
          null;
      }
      applyFindHighlights(
        matches.map((m) => m.range),
        activeMatch?.range ?? null,
        highlightOwner,
      );
      if (shouldScroll && activeMatch !== null) {
        scrollRangeIntoViewWithMargin(activeMatch.range, FIND_SCROLL_TOP_MARGIN_PX);
      }
      return matches;
    },
    [columnRef, highlightOwner],
  );

  // Navigate to a specific match index (triggers on-demand `loadThrough` only when needed).
  const navigateToIndex = useCallback(
    async (nextIndex: number, rawQuery: string) => {
      const folded = foldFindQuery(rawQuery);
      if (folded.length === 0 || nextIndex < 0) return;

      const myJumpSeq = ++jumpSeqRef.current;
      const isCancelled = () => jumpSeqRef.current !== myJumpSeq;
      clearTransientTimer();
      clearFindHighlights(jumpHighlightOwner);
      setJumping(false);

      if (!useBackendSearchRef.current || domFallbackRef.current) {
        // Path A (or degraded DOM fallback): pure DOM navigation + auto-expand.
        flushTailHydration();
        const container = columnRef.current;
        if (container === null) return;
        let matches = collectConversationMatches(container, folded);
        const match = matches[nextIndex];
        if (match === undefined) {
          applyFindHighlights(
            matches.map((m) => m.range),
            null,
            highlightOwner,
          );
          return;
        }
        if (expandCollapsedAncestors(match.range.startContainer)) {
          await waitAnimationFrame();
          if (isCancelled()) return;
          const refreshedContainer = columnRef.current;
          if (refreshedContainer === null) return;
          matches = collectConversationMatches(refreshedContainer, folded);
        }
        domMatchesRef.current = matches;
        const settled = matches[nextIndex] ?? matches[0] ?? null;
        applyFindHighlights(
          matches.map((m) => m.range),
          settled?.range ?? null,
          highlightOwner,
        );
        if (settled !== null) {
          scrollRangeIntoViewWithMargin(settled.range, FIND_SCROLL_TOP_MARGIN_PX);
        }
        return;
      }

      // Path B: paginated long session — resolve virtual match and load history on demand if needed.
      const target = resolveVirtualTarget(remoteHitsRef.current, nextIndex);
      if (target === null) return;

      const needsLoad = needsHistoryLoadForSeq(hasMoreRef.current, firstSeqRef.current, target.seq);
      if (needsLoad) {
        setJumping(true);
        try {
          await loadThrough(target.seq as SessionSeq);
        } catch {
          if (!isCancelled()) highlightVisibleDom(folded);
          return;
        } finally {
          if (!isCancelled()) setJumping(false);
        }
        if (isCancelled()) return;
      }

      flushTailHydration();
      const messageEl = await waitForMessageElement(
        columnRef,
        {
          seq: target.seq,
          ...(target.messageId !== undefined ? { messageId: target.messageId } : {}),
          query: rawQuery,
        },
        isCancelled,
        18,
        revealTargetRef.current,
      );
      if (isCancelled()) return;
      if (messageEl === null) {
        highlightVisibleDom(folded);
        return;
      }

      if (expandCollapsedAncestors(messageEl)) {
        await waitAnimationFrame();
        if (isCancelled()) return;
      }

      const matches = highlightVisibleDom(
        folded,
        {
          seq: target.seq,
          messageId: target.messageId,
          occurrenceInMessage: target.occurrenceInMessage,
        },
        true,
      );
      // Fallback if folded DOM count differed slightly from backend occurrence index.
      const landed = matches.some(
        (m) =>
          (target.messageId !== undefined && m.messageId === target.messageId) ||
          m.seq === target.seq,
      );
      if (!landed) {
        scrollRangeIntoViewWithMargin(messageEl, FIND_SCROLL_TOP_MARGIN_PX);
      }
    },
    [
      clearTransientTimer,
      columnRef,
      flushTailHydration,
      highlightOwner,
      highlightVisibleDom,
      jumpHighlightOwner,
      loadThrough,
    ],
  );

  // Re-run search when query or pagination mode changes while the Find Bar is open.
  useEffect(() => {
    if (!open || !openRef.current) return;
    const folded = foldFindQuery(query);
    const myReqSeq = ++requestSeqRef.current;
    const prevCriteria = prevSearchCriteriaRef.current;
    const onlyHasMoreFlippedToFalse =
      !useBackendSearch &&
      prevCriteria !== null &&
      prevCriteria.sessionId === sessionId &&
      prevCriteria.folded === folded &&
      prevCriteria.hasMore;
    prevSearchCriteriaRef.current = { sessionId, folded, hasMore: useBackendSearch };

    if (!onlyHasMoreFlippedToFalse) {
      jumpSeqRef.current += 1;
      setJumping(false);
      domFallbackRef.current = false;
    }

    if (folded.length === 0) {
      clearFindHighlights(highlightOwner);
      domMatchesRef.current = [];
      remoteHitsRef.current = [];
      setTotalMatches(0);
      setActiveIndex(-1);
      setSearching(false);
      setError(false);
      return;
    }

    if (!useBackendSearch) {
      // Path A: instant DOM search (<5ms, zero network round-trips).
      const priorTarget = onlyHasMoreFlippedToFalse
        ? resolveVirtualTarget(remoteHitsRef.current, activeIndexRef.current)
        : null;
      flushTailHydration();
      setSearching(false);
      setError(false);
      domFallbackRef.current = false;
      const container = columnRef.current;
      if (container === null) {
        remoteHitsRef.current = [];
        setTotalMatches(0);
        setActiveIndex(-1);
        return;
      }
      const matches = collectConversationMatches(container, folded);
      domMatchesRef.current = matches;
      remoteHitsRef.current = [];
      const nextTotal = matches.length;
      setTotalMatches(nextTotal);
      let nextActive = nextTotal > 0 ? 0 : -1;
      if (onlyHasMoreFlippedToFalse && nextTotal > 0) {
        const matchedIdx =
          priorTarget !== null
            ? matches.findIndex(
                (m) =>
                  ((priorTarget.messageId !== undefined && m.messageId === priorTarget.messageId) ||
                    m.seq === priorTarget.seq) &&
                  m.occurrenceInMessage === priorTarget.occurrenceInMessage,
              )
            : -1;
        nextActive =
          matchedIdx >= 0
            ? matchedIdx
            : activeIndexRef.current >= 0
              ? Math.min(activeIndexRef.current, nextTotal - 1)
              : 0;
      }
      setActiveIndex(nextActive);
      const activeRange = nextActive >= 0 ? (matches[nextActive]?.range ?? null) : null;
      applyFindHighlights(
        matches.map((m) => m.range),
        activeRange,
        highlightOwner,
      );
      if (!onlyHasMoreFlippedToFalse && activeRange !== null) {
        scrollRangeIntoViewWithMargin(activeRange, FIND_SCROLL_TOP_MARGIN_PX);
      }
      return;
    }

    // Path B: paginated long session — debounced backend single-session search.
    // Highlight already-rendered matches immediately for responsive visual feedback,
    // without ever triggering `loadThrough`.
    remoteHitsRef.current = [];
    highlightVisibleDom(folded);
    setSearching(true);
    setError(false);

    const abort = new AbortController();
    const timer = window.setTimeout(() => {
      void fetchSessionFindIn(sessionId, query, abort.signal)
        .then((result) => {
          if (requestSeqRef.current !== myReqSeq || abort.signal.aborted) return;
          domFallbackRef.current = false;
          remoteHitsRef.current = result.items;
          setTotalMatches(result.totalMatches);
          const firstTarget =
            result.totalMatches > 0 ? resolveVirtualTarget(result.items, 0) : null;
          const firstLoaded =
            firstTarget !== null &&
            !needsHistoryLoadForSeq(hasMoreRef.current, firstSeqRef.current, firstTarget.seq);
          const highlighted = highlightVisibleDom(
            folded,
            firstLoaded && firstTarget !== null
              ? {
                  seq: firstTarget.seq,
                  messageId: firstTarget.messageId,
                  occurrenceInMessage: firstTarget.occurrenceInMessage,
                }
              : undefined,
            firstLoaded,
          );
          const firstMounted =
            firstLoaded &&
            firstTarget !== null &&
            highlighted.some(
              (m) =>
                (firstTarget.messageId !== undefined && m.messageId === firstTarget.messageId) ||
                m.seq === firstTarget.seq,
            );
          setActiveIndex(firstMounted ? 0 : -1);
          setSearching(false);
          setError(false);
        })
        .catch((err: unknown) => {
          if (requestSeqRef.current !== myReqSeq || abort.signal.aborted) return;
          if (err instanceof DOMException && err.name === "AbortError") return;
          remoteHitsRef.current = [];
          domFallbackRef.current = true;
          setSearching(false);
          setError(true);
          // Fallback to visible DOM matches if backend search is unavailable.
          const visible = highlightVisibleDom(folded);
          const nextActive = visible.length > 0 ? 0 : -1;
          const activeFallbackRange = nextActive >= 0 ? (visible[nextActive]?.range ?? null) : null;
          setTotalMatches(visible.length);
          setActiveIndex(nextActive);
          applyFindHighlights(
            visible.map((m) => m.range),
            activeFallbackRange,
            highlightOwner,
          );
          if (activeFallbackRange !== null) {
            scrollRangeIntoViewWithMargin(activeFallbackRange, FIND_SCROLL_TOP_MARGIN_PX);
          }
        });
    }, REMOTE_DEBOUNCE_MS);

    return () => {
      window.clearTimeout(timer);
      abort.abort();
    };
  }, [
    open,
    query,
    useBackendSearch,
    sessionId,
    columnRef,
    flushTailHydration,
    highlightOwner,
    highlightVisibleDom,
  ]);

  // Keep highlights synced when rendered message count or virtual window changes
  // without resetting the user's current activeIndex or re-firing backend RPCs.
  useEffect(() => {
    const nextRenderSig = `${renderedCount}:${renderedKey ?? ""}`;
    if (lastRenderedKeyRef.current === nextRenderSig) return;
    lastRenderedKeyRef.current = nextRenderSig;
    if (!openRef.current) return;
    const folded = foldFindQuery(queryRef.current);
    if (folded.length === 0) return;
    const container = columnRef.current;
    if (container === null) return;

    if (!useBackendSearchRef.current || domFallbackRef.current) {
      const matches = collectConversationMatches(container, folded);
      domMatchesRef.current = matches;
      const nextTotal = matches.length;
      setTotalMatches(nextTotal);
      const currentActive = activeIndexRef.current;
      const preservedActive =
        nextTotal === 0 ? -1 : currentActive >= 0 ? Math.min(currentActive, nextTotal - 1) : 0;
      if (preservedActive !== currentActive) setActiveIndex(preservedActive);
      applyFindHighlights(
        matches.map((m) => m.range),
        preservedActive >= 0 ? (matches[preservedActive]?.range ?? null) : null,
        highlightOwner,
      );
      return;
    }

    const currentTarget = resolveVirtualTarget(remoteHitsRef.current, activeIndexRef.current);
    highlightVisibleDom(
      folded,
      currentTarget !== null
        ? {
            seq: currentTarget.seq,
            messageId: currentTarget.messageId,
            occurrenceInMessage: currentTarget.occurrenceInMessage,
          }
        : undefined,
    );
  }, [renderedCount, renderedKey, columnRef, highlightOwner, highlightVisibleDom]);

  const setQuery = useCallback((next: string) => {
    setQueryState(next);
  }, []);

  const step = useCallback(
    (delta: 1 | -1) => {
      if (totalMatches <= 0 || searching || jumping) return;
      const nextIndex = stepFindIndex(activeIndex, totalMatches, delta);
      setActiveIndex(nextIndex);
      void navigateToIndex(nextIndex, query);
    },
    [activeIndex, jumping, navigateToIndex, query, searching, totalMatches],
  );

  // Scoped Cmd+F / Ctrl+F and Esc listener (bubble phase so right-sidebar preview and hydration hooks run first).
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

        // Prefill from a short, single-line selection inside the conversation container.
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

      if (event.key === "Escape" && openRef.current) {
        if (event.isComposing || event.keyCode === 229) return;
        if (!shouldHandleChatFindKeyEvent(event, document, scopeRef?.current ?? null, "escape")) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };

    window.addEventListener("keydown", onKeyDown, false);
    return () => {
      window.removeEventListener("keydown", onKeyDown, false);
    };
  }, [close, columnRef, scopeRef]);

  // Execute Cmd+K (#2269) global message search jumps with on-demand pagination + auto-expand + CSS.highlights.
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

      // If seq is absent on a paginated session, resolve it via single-session findIn first.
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
          // Best-effort fallback to DOM lookup below.
        }
      }

      if (
        targetSeq !== undefined &&
        needsHistoryLoadForSeq(hasMoreRef.current, firstSeqRef.current, targetSeq)
      ) {
        try {
          await loadThrough(targetSeq as SessionSeq);
        } catch {
          // Proceed with best-effort DOM locate if pagination failed.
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
      if (primaryRange !== null) {
        applyFindHighlights(ranges, primaryRange, jumpHighlightOwner);
        scrollRangeIntoViewWithMargin(primaryRange, FIND_SCROLL_TOP_MARGIN_PX);
        transientClearTimerRef.current = window.setTimeout(() => {
          clearFindHighlights(jumpHighlightOwner);
          transientClearTimerRef.current = undefined;
        }, JUMP_TRANSIENT_HIGHLIGHT_MS);
      } else {
        scrollRangeIntoViewWithMargin(messageEl, FIND_SCROLL_TOP_MARGIN_PX);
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

  // Consume any jump queued before ChatView finished opening, and listen for live jumps.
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

  return {
    open,
    query,
    activeIndex,
    totalMatches,
    searching,
    jumping,
    error,
    inputRef,
    setQuery,
    step,
    close,
  };
}

export interface ChatFindBarProps {
  readonly find: ChatFindState;
  readonly t: ChatViewSlotProps["t"];
  readonly topOffset?: number;
}

export function ChatFindBar({ find, t, topOffset = 0 }: ChatFindBarProps) {
  if (!find.open) return null;

  const hasQuery = find.query.trim().length > 0;
  const countText =
    find.searching || find.jumping
      ? t("find.searching")
      : !hasQuery
        ? ""
        : `${String(find.totalMatches > 0 ? find.activeIndex + 1 : 0)} / ${String(find.totalMatches)}`;
  const noMatches = hasQuery && !find.searching && !find.jumping && find.totalMatches === 0;
  const hasMatches = hasQuery && !find.searching && !find.jumping && find.totalMatches > 0;
  const showFallback = find.error && hasQuery && !find.searching && !find.jumping;
  const showDivider = countText.length > 0 || showFallback;

  const handleContainerKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      find.close();
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      find.step(event.shiftKey ? -1 : 1);
    }
  };

  const countClassName = noMatches
    ? `${css.count} ${css.countEmpty}`
    : hasMatches
      ? `${css.count} ${css.countActive}`
      : css.count;

  const barStyle =
    topOffset > 0
      ? ({ "--dsh-find-bar-top-offset": `${String(topOffset)}px` } as CSSProperties)
      : undefined;

  return (
    <search
      className={css.bar}
      style={barStyle}
      aria-label={t("find.ariaLabel")}
      data-chat-find-bar=""
      onKeyDown={handleContainerKeyDown}
    >
      <div
        className={css.inputWrap}
        onPointerDown={(event) => {
          if (event.target === find.inputRef.current) return;
          event.preventDefault();
          find.inputRef.current?.focus();
        }}
      >
        <UiIcon icon={Search01Icon} className={css.searchIcon} size={14} />
        <input
          ref={find.inputRef}
          type="text"
          className={css.input}
          value={find.query}
          placeholder={t("find.placeholder")}
          aria-label={t("find.placeholder")}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => find.setQuery(event.target.value)}
          onKeyDown={handleKeyDown}
        />
      </div>
      {showFallback && (
        <span className={css.fallbackBadge} role="alert" title={t("find.fallbackHint")}>
          {t("find.fallbackLabel")}
        </span>
      )}
      {countText.length > 0 && (
        <span className={countClassName} role="status" aria-live="polite">
          {countText}
        </span>
      )}
      <span
        className={showDivider ? `${css.divider} ${css.dividerVisible}` : css.divider}
        aria-hidden="true"
      />
      <div className={css.actions}>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t("find.prev")}
          title={t("find.prev")}
          disabled={find.totalMatches <= 0 || find.searching || find.jumping}
          onClick={() => find.step(-1)}
        >
          <UiIcon icon={ArrowUp01Icon} size={15} />
        </button>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t("find.next")}
          title={t("find.next")}
          disabled={find.totalMatches <= 0 || find.searching || find.jumping}
          onClick={() => find.step(1)}
        >
          <UiIcon icon={ArrowDown01Icon} size={15} />
        </button>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t("find.close")}
          title={t("find.close")}
          onClick={find.close}
        >
          <UiIcon icon={Cancel01Icon} size={15} />
        </button>
      </div>
    </search>
  );
}
