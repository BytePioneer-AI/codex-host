/**
 * Floating Cmd/Ctrl+F find bar for Group Chat with per-member sender filtering,
 * virtualized timeline jump, and CSS Custom Highlight matching.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode, RefObject } from "react";
import clsx from "clsx";
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
  UserIcon,
} from "@hugeicons/core-free-icons";
import type { GroupMessage } from "@codexhost/shared-contracts";
import type { TranslateNS } from "@deepseek-ai/dsh-client-core";
import {
  IconChevronDownOutlineRegular,
  Menu,
  type MenuEntry,
  UiIcon,
} from "@deepseek-ai/dsh-client-ui-primitives";
import { MemberAvatar } from "./GroupAvatarStack.tsx";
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
import {
  EMPTY_SENDER_FILTER,
  formatSelectedSenderLabels,
  toggleSenderFilter,
  type GroupSenderFilterOption,
} from "./sender-filter.ts";
import css from "./GroupFindBar.module.css";

const ALL_SENDERS_MENU_ID = "__all_find_senders__";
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
  const [senderFilterIds, setSenderFilterIds] = useState<ReadonlySet<string>>(EMPTY_SENDER_FILTER);
  const [senderMenuOpen, setSenderMenuOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [navRequestSeq, setNavRequestSeq] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);
  const jumpSeqRef = useRef(0);
  const activeHitIdentityRef = useRef<{
    readonly seq: number;
    readonly occurrenceInMessage: number;
  } | null>(null);
  const lastNavigatedSeqRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;

  const availableSenderOptions = useMemo(() => {
    if (selectedSenderIds === undefined || selectedSenderIds.size === 0) {
      return senderFilterOptions;
    }
    return senderFilterOptions.filter((option) => selectedSenderIds.has(option.id));
  }, [senderFilterOptions, selectedSenderIds]);

  const effectiveSenderIds = useMemo<ReadonlySet<string>>(() => {
    if (senderFilterIds.size === 0) return EMPTY_SENDER_FILTER;
    const availableIds = new Set(availableSenderOptions.map((option) => option.id));
    const filtered = new Set<string>();
    for (const id of senderFilterIds) {
      if (availableIds.has(id)) filtered.add(id);
    }
    return filtered.size === 0 ? EMPTY_SENDER_FILTER : filtered;
  }, [availableSenderOptions, senderFilterIds]);

  const senderMenuItems = useMemo<readonly MenuEntry[]>(() => {
    const entries: MenuEntry[] = [
      {
        id: ALL_SENDERS_MENU_ID,
        label: t("find.allSenders"),
      },
      { type: "separator", id: "find-sender-sep" },
    ];
    for (const option of availableSenderOptions) {
      entries.push({
        id: option.id,
        role: "menuitemcheckbox",
        icon:
          option.kind === "user" ? (
            <UiIcon icon={UserIcon} size={14} />
          ) : (
            <MemberAvatar
              member={
                option.member ?? {
                  displayName: option.label,
                  harnessId: "codex",
                }
              }
              size={14}
            />
          ),
        label: option.label,
      });
    }
    return entries;
  }, [availableSenderOptions, t]);

  const senderMenuSelectedIds = useMemo(
    () => (effectiveSenderIds.size === 0 ? [ALL_SENDERS_MENU_ID] : Array.from(effectiveSenderIds)),
    [effectiveSenderIds],
  );

  const selectedSenderNames = useMemo(
    () =>
      formatSelectedSenderLabels(
        availableSenderOptions,
        effectiveSenderIds,
        t("timeline.nameSeparator"),
      ),
    [availableSenderOptions, effectiveSenderIds, t],
  );

  const senderButtonLabel = useMemo(() => {
    if (effectiveSenderIds.size === 0) return t("find.allSenders");
    if (effectiveSenderIds.size === 1) return selectedSenderNames;
    return t("find.selectedSendersCount", { count: String(effectiveSenderIds.size) });
  }, [effectiveSenderIds.size, selectedSenderNames, t]);

  const handleSelectSenderMenuItem = useCallback((id: string) => {
    if (id === ALL_SENDERS_MENU_ID) {
      setSenderFilterIds(EMPTY_SENDER_FILTER);
      setSenderMenuOpen(false);
      activeHitIdentityRef.current = null;
      setActiveIndex(-1);
      return;
    }
    setSenderFilterIds((prev) => toggleSenderFilter(prev, id));
    activeHitIdentityRef.current = null;
    setActiveIndex(-1);
  }, []);

  const foldedQuery = useMemo(() => foldGroupFindQuery(query), [query]);
  const foldedQueryRef = useRef(foldedQuery);
  foldedQueryRef.current = foldedQuery;

  const hits = useMemo<readonly GroupFindHit[]>(() => {
    if (!open || foldedQuery.length === 0) return [];
    return collectGroupMessageMatches(messages, foldedQuery, effectiveSenderIds);
  }, [open, messages, foldedQuery, effectiveSenderIds]);

  const matchedSeqSet = useMemo(() => {
    const set = new Set<number>();
    for (const hit of hits) set.add(hit.seq);
    return set;
  }, [hits]);

  const close = useCallback(() => {
    jumpSeqRef.current += 1;
    activeHitIdentityRef.current = null;
    clearGroupFindHighlights();
    openRef.current = false;
    setSenderMenuOpen(false);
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
    activeHitIdentityRef.current = null;
    clearGroupFindHighlights();
    openRef.current = false;
    setSenderMenuOpen(false);
    setOpen(false);
    setQuery("");
    setSenderFilterIds(EMPTY_SENDER_FILTER);
    setActiveIndex(-1);
  }, [roomId]);

  // Clear custom highlights on unmount.
  useEffect(() => {
    return () => {
      jumpSeqRef.current += 1;
      clearGroupFindHighlights();
    };
  }, []);

  // Preserve active hit by (seq, occurrenceInMessage) across history loads / message updates,
  // and only trigger scroll navigation when the active hit identity changes.
  useEffect(() => {
    if (!open || hits.length === 0) {
      jumpSeqRef.current += 1;
      activeHitIdentityRef.current = null;
      setActiveIndex(-1);
      clearGroupFindHighlights();
      return;
    }
    const prevId = activeHitIdentityRef.current;
    if (prevId !== null) {
      const preservedIdx = hits.findIndex(
        (h) => h.seq === prevId.seq && h.occurrenceInMessage === prevId.occurrenceInMessage,
      );
      if (preservedIdx !== -1) {
        setActiveIndex(preservedIdx);
        return;
      }
    }
    const nextIndex = hits.length - 1;
    const nextHit = hits[nextIndex];
    activeHitIdentityRef.current =
      nextHit !== undefined
        ? { seq: nextHit.seq, occurrenceInMessage: nextHit.occurrenceInMessage }
        : null;
    setActiveIndex(nextIndex);
    setNavRequestSeq((n) => n + 1);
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

  // Scroll to the active hit only when an explicit navigation/search change requested it;
  // otherwise refresh visible highlights in place without hijacking the user's scroll position.
  useEffect(() => {
    if (!open || activeIndex < 0 || activeIndex >= hits.length) return;
    const hit = hits[activeIndex];
    if (hit === undefined) return;
    if (navRequestSeq !== lastNavigatedSeqRef.current) {
      lastNavigatedSeqRef.current = navRequestSeq;
      void revealAndHighlightHit(hit);
      return;
    }
    applyVisibleHighlights(hit);
  }, [open, activeIndex, hits, navRequestSeq, applyVisibleHighlights, revealAndHighlightHit]);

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
      if (event.defaultPrevented) return;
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
          if (foldGroupFindQuery(prefill) !== foldedQueryRef.current) {
            activeHitIdentityRef.current = null;
            setActiveIndex(-1);
          }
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
      const nextIndex = stepGroupFindIndex(activeIndex, hits.length, delta);
      const nextHit = hits[nextIndex];
      activeHitIdentityRef.current =
        nextHit !== undefined
          ? { seq: nextHit.seq, occurrenceInMessage: nextHit.occurrenceInMessage }
          : null;
      setActiveIndex(nextIndex);
      setNavRequestSeq((n) => n + 1);
    },
    [activeIndex, hits],
  );

  const handleBarKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing || event.key === "Process") return;
    if (event.key === "Escape" && !event.defaultPrevented && !senderMenuOpen) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };

  const handleInputKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.key === "Process") return;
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
    <div
      className={css.bar}
      role="search"
      aria-label={t("find.ariaLabel")}
      data-group-find-bar=""
      onKeyDown={handleBarKeyDown}
    >
      <div className={css.inputWrap}>
        <UiIcon icon={Search01Icon} size={14} className={css.searchIcon} />
        <input
          ref={inputRef}
          type="text"
          className={css.input}
          value={query}
          onChange={(event) => {
            const next = event.target.value;
            setQuery(next);
            if (foldGroupFindQuery(next) !== foldedQuery) {
              activeHitIdentityRef.current = null;
              setActiveIndex(-1);
            }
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
          <Menu
            open={senderMenuOpen}
            onClose={() => setSenderMenuOpen(false)}
            align="end"
            portal
            items={senderMenuItems}
            selectedIds={senderMenuSelectedIds}
            onSelect={handleSelectSenderMenuItem}
            anchor={
              <button
                type="button"
                className={clsx(
                  css.senderTrigger,
                  effectiveSenderIds.size > 0 && css.senderTriggerActive,
                )}
                aria-label={t("find.senderFilterAria")}
                aria-haspopup="menu"
                aria-expanded={senderMenuOpen}
                title={
                  selectedSenderNames !== "" ? selectedSenderNames : t("find.senderFilterAria")
                }
                onClick={() => setSenderMenuOpen((prev) => !prev)}
              >
                <span className={css.senderTriggerLabel}>{senderButtonLabel}</span>
                <IconChevronDownOutlineRegular size={12} className={css.senderTriggerChevron} />
              </button>
            }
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
