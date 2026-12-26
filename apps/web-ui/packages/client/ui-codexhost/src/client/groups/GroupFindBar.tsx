/**
 * Floating Cmd/Ctrl+F find bar for Group Chat with per-member sender filtering,
 * virtualized timeline jump, and CSS Custom Highlight matching.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from "react";
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import type { GroupMessage } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-core";
import { SelectField, type SelectFieldOption, UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import {
  applyGroupFindHighlights,
  clearGroupFindHighlights,
  collectGroupMessageMatches,
  extractGroupSelectionPrefill,
  findRangesInGroupMessage,
  foldGroupFindQuery,
  isGroupFindShortcutEvent,
  shouldHandleGroupFindKeyEvent,
  stepGroupFindIndex,
  type GroupFindHit,
} from "./group-find.ts";
import type { GroupSenderFilterOption } from "./sender-filter.ts";
import css from "./GroupFindBar.module.css";

const FIND_SCROLL_TOP_MARGIN_PX = 76;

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

export interface GroupFindBarProps {
  readonly roomId: string;
  readonly messages: readonly GroupMessage[];
  readonly senderFilterOptions: readonly GroupSenderFilterOption[];
  readonly selectedSenderIds?: ReadonlySet<string> | undefined;
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly onLoadEarlier: () => void | boolean | Promise<void | boolean>;
  readonly scopeRef: RefObject<HTMLDivElement | null>;
  readonly scrollRef: RefObject<HTMLDivElement | null>;
  readonly innerRef: RefObject<HTMLDivElement | null>;
  readonly revealMessageBySeq: (seq: number, align?: "start" | "center") => boolean;
  readonly scrollToNavigationTop: (targetTop: number) => void;
  readonly t: TranslateNS<"codexhostGroups">;
}

export function GroupFindBar({
  roomId,
  messages,
  senderFilterOptions,
  selectedSenderIds,
  hasMore,
  loadingOlder,
  onLoadEarlier,
  scopeRef,
  scrollRef,
  innerRef,
  revealMessageBySeq,
  scrollToNavigationTop,
  t,
}: GroupFindBarProps): ReactNode {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [senderFilterId, setSenderFilterId] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const jumpSeqRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;

  const availableSenderOptions = useMemo(() => {
    if (selectedSenderIds === undefined || selectedSenderIds.size === 0) {
      return senderFilterOptions;
    }
    return senderFilterOptions.filter((option) => selectedSenderIds.has(option.id));
  }, [senderFilterOptions, selectedSenderIds]);

  const effectiveSenderId = useMemo(() => {
    if (senderFilterId === "") return "";
    return availableSenderOptions.some((option) => option.id === senderFilterId)
      ? senderFilterId
      : "";
  }, [availableSenderOptions, senderFilterId]);

  const senderSelectOptions = useMemo<readonly SelectFieldOption<string>[]>(
    () => [
      { value: "", label: t("find.allSenders") },
      ...availableSenderOptions.map((option) => ({
        value: option.id,
        label: option.label,
      })),
    ],
    [availableSenderOptions, t],
  );

  const foldedQuery = useMemo(() => foldGroupFindQuery(query), [query]);

  const hits = useMemo<readonly GroupFindHit[]>(() => {
    if (!open || foldedQuery.length === 0) return [];
    return collectGroupMessageMatches(messages, foldedQuery, effectiveSenderId);
  }, [open, messages, foldedQuery, effectiveSenderId]);

  const matchedSeqSet = useMemo(() => {
    const set = new Set<number>();
    for (const hit of hits) set.add(hit.seq);
    return set;
  }, [hits]);

  const close = useCallback(() => {
    jumpSeqRef.current += 1;
    clearGroupFindHighlights();
    openRef.current = false;
    setOpen(false);
    const prevFocus = restoreFocusRef.current;
    restoreFocusRef.current = null;
    if (prevFocus?.isConnected) {
      prevFocus.focus();
    }
  }, []);

  // Reset cleanly when switching rooms.
  useEffect(() => {
    jumpSeqRef.current += 1;
    clearGroupFindHighlights();
    openRef.current = false;
    setOpen(false);
    setQuery("");
    setSenderFilterId("");
    setActiveIndex(-1);
  }, [roomId]);

  // Clear custom highlights on unmount.
  useEffect(() => {
    return () => {
      jumpSeqRef.current += 1;
      clearGroupFindHighlights();
    };
  }, []);

  // Keep activeIndex in bounds whenever matches change.
  useEffect(() => {
    if (!open || hits.length === 0) {
      setActiveIndex(-1);
      clearGroupFindHighlights();
      return;
    }
    setActiveIndex((prev) => {
      if (prev >= 0 && prev < hits.length) return prev;
      return hits.length - 1;
    });
  }, [open, hits]);

  const applyVisibleHighlights = useCallback(
    (activeHit: GroupFindHit | null): Range | null => {
      const innerEl = innerRef.current;
      if (!openRef.current || innerEl === null || foldedQuery.length === 0 || hits.length === 0) {
        clearGroupFindHighlights();
        return null;
      }
      const allRanges: Range[] = [];
      let activeRange: Range | null = null;
      const rows = innerEl.querySelectorAll<HTMLElement>("[data-group-msg-seq]");
      for (const row of rows) {
        const seqAttr = row.getAttribute("data-group-msg-seq");
        const seq = seqAttr !== null ? Number(seqAttr) : Number.NaN;
        if (!Number.isFinite(seq) || !matchedSeqSet.has(seq)) continue;
        const ranges = findRangesInGroupMessage(row, foldedQuery);
        for (let i = 0; i < ranges.length; i += 1) {
          const range = ranges[i];
          if (range === undefined) continue;
          allRanges.push(range);
          if (activeHit !== null && activeHit.seq === seq && i === activeHit.occurrenceInMessage) {
            activeRange = range;
          }
        }
        if (
          activeHit !== null &&
          activeHit.seq === seq &&
          activeRange === null &&
          ranges.length > 0
        ) {
          activeRange = ranges[Math.min(activeHit.occurrenceInMessage, ranges.length - 1)] ?? null;
        }
      }
      applyGroupFindHighlights(allRanges, activeRange);
      return activeRange;
    },
    [foldedQuery, hits.length, innerRef, matchedSeqSet],
  );

  const revealAndHighlightHit = useCallback(
    async (hit: GroupFindHit) => {
      const token = (jumpSeqRef.current += 1);
      const isCancelled = () => jumpSeqRef.current !== token || !openRef.current;

      const findRow = (): HTMLElement | null =>
        innerRef.current?.querySelector<HTMLElement>(`[data-group-msg-seq="${String(hit.seq)}"]`) ??
        null;

      let row = findRow();
      if (row === null) {
        revealMessageBySeq(hit.seq, "center");
        for (let attempt = 0; attempt < 12; attempt += 1) {
          if (isCancelled()) return;
          await waitAnimationFrame();
          row = findRow();
          if (row !== null) break;
          if (attempt < 3) {
            revealMessageBySeq(hit.seq, "center");
          }
        }
      }
      if (isCancelled()) return;

      const activeRange = applyVisibleHighlights(hit);
      const scrollEl = scrollRef.current;
      if (scrollEl === null) return;

      const scrollRect = scrollEl.getBoundingClientRect();
      const targetRect =
        activeRange !== null
          ? (Array.from(activeRange.getClientRects()).find(
              (r) => r.width !== 0 || r.height !== 0,
            ) ?? activeRange.getBoundingClientRect())
          : row?.getBoundingClientRect();

      if (targetRect !== undefined && (targetRect.width !== 0 || targetRect.height !== 0)) {
        const isAbove = targetRect.top < scrollRect.top + FIND_SCROLL_TOP_MARGIN_PX;
        const isBelow = targetRect.bottom > scrollRect.bottom - 24;
        if (isAbove || isBelow) {
          const targetTop = Math.max(
            0,
            scrollEl.scrollTop + targetRect.top - scrollRect.top - scrollEl.clientHeight * 0.3,
          );
          scrollToNavigationTop(targetTop);
        }
      }
    },
    [applyVisibleHighlights, innerRef, revealMessageBySeq, scrollRef, scrollToNavigationTop],
  );

  // Navigate and highlight whenever activeIndex changes.
  useEffect(() => {
    if (!open || activeIndex < 0 || activeIndex >= hits.length) return;
    const hit = hits[activeIndex];
    if (hit === undefined) return;
    void revealAndHighlightHit(hit);
  }, [open, activeIndex, hits, revealAndHighlightHit]);

  // Refresh highlights when the user scrolls the virtualized timeline.
  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!open || foldedQuery.length === 0 || hits.length === 0 || scrollEl === null) return;
    let rafId: number | null = null;
    const handleScroll = () => {
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        const activeHit =
          activeIndex >= 0 && activeIndex < hits.length ? (hits[activeIndex] ?? null) : null;
        applyVisibleHighlights(activeHit);
      });
    };
    scrollEl.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      scrollEl.removeEventListener("scroll", handleScroll);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [open, foldedQuery, hits, activeIndex, scrollRef, applyVisibleHighlights]);

  // Global Cmd/Ctrl+F shortcut scoped to this Group Chat page.
  useEffect(() => {
    if (typeof window === "undefined" || typeof document === "undefined") return;
    const isMac = isMacPlatform();
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!isGroupFindShortcutEvent(event, isMac)) return;
      if (!shouldHandleGroupFindKeyEvent(event, document, scopeRef.current)) return;
      event.preventDefault();
      event.stopPropagation();

      if (!openRef.current) {
        restoreFocusRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
      }

      const selection = window.getSelection?.();
      const innerEl = innerRef.current;
      if (
        selection != null &&
        !selection.isCollapsed &&
        innerEl !== null &&
        selection.anchorNode !== null &&
        innerEl.contains(selection.anchorNode)
      ) {
        const prefill = extractGroupSelectionPrefill(selection.toString());
        if (prefill !== null) {
          setQuery(prefill);
        }
      }

      openRef.current = true;
      setOpen(true);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    };

    window.addEventListener("keydown", handleKeyDown, true);
    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [innerRef, scopeRef]);

  const step = useCallback(
    (delta: 1 | -1) => {
      if (hits.length <= 0) return;
      setActiveIndex((prev) => stepGroupFindIndex(prev, hits.length, delta));
    },
    [hits.length],
  );

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.key === "Process") return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      step(event.shiftKey ? -1 : 1);
    }
  };

  if (!open) return null;

  const hasQuery = foldedQuery.length > 0;
  const totalMatches = hits.length;
  const countText = !hasQuery
    ? ""
    : totalMatches === 0
      ? "0/0"
      : `${String(activeIndex + 1)}/${String(totalMatches)}`;

  return (
    <div className={css.bar} role="search" aria-label={t("find.ariaLabel")} data-group-find-bar="">
      <div className={css.inputWrap}>
        <UiIcon icon={Search01Icon} size={14} className={css.searchIcon} />
        <input
          ref={inputRef}
          type="text"
          className={css.input}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIndex(-1);
          }}
          onKeyDown={handleInputKeyDown}
          placeholder={t("find.placeholder")}
          aria-label={t("find.ariaLabel")}
          spellCheck={false}
          autoComplete="off"
        />
      </div>

      {availableSenderOptions.length > 0 && (
        <div className={css.senderSelectWrap}>
          <SelectField<string>
            size="sm"
            portal
            align="end"
            value={effectiveSenderId}
            options={senderSelectOptions}
            ariaLabel={t("find.senderFilterAria")}
            menuLabel={t("find.senderFilterAria")}
            className={css.senderSelect}
            onChange={(next) => {
              setSenderFilterId(next);
              setActiveIndex(-1);
            }}
          />
        </div>
      )}

      {countText !== "" && (
        <span
          className={hasQuery && totalMatches === 0 ? `${css.count} ${css.countEmpty}` : css.count}
          aria-live="polite"
        >
          {countText}
        </span>
      )}

      {hasQuery && hasMore && (
        <button
          type="button"
          className={css.loadEarlierBtn}
          disabled={loadingOlder}
          title={t("find.loadEarlierHint")}
          onClick={() => {
            void onLoadEarlier();
          }}
        >
          {loadingOlder ? t("find.loadingEarlier") : t("find.loadEarlier")}
        </button>
      )}

      <span className={css.divider} aria-hidden="true" />

      <div className={css.actions}>
        <button
          type="button"
          className={css.iconButton}
          onClick={() => step(-1)}
          disabled={totalMatches === 0}
          aria-label={t("find.prev")}
          title={t("find.prev")}
        >
          <UiIcon icon={ArrowUp01Icon} size={14} />
        </button>
        <button
          type="button"
          className={css.iconButton}
          onClick={() => step(1)}
          disabled={totalMatches === 0}
          aria-label={t("find.next")}
          title={t("find.next")}
        >
          <UiIcon icon={ArrowDown01Icon} size={14} />
        </button>
        <button
          type="button"
          className={css.iconButton}
          onClick={close}
          aria-label={t("find.close")}
          title={t("find.close")}
        >
          <UiIcon icon={Cancel01Icon} size={14} />
        </button>
      </div>
    </div>
  );
}
