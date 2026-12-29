import { useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
  Search01Icon,
} from "@hugeicons/core-free-icons";
import { UiIcon } from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../../contract/slots.ts";
import type { ChatFindState } from "./use-chat-find.ts";
import css from "./ChatFindBar.module.css";

export {
  useChatFind,
  type ChatFindRevealTarget,
  type ChatFindState,
  type UseChatFindOptions,
} from "./use-chat-find.ts";

export interface ChatFindBarProps {
  readonly find: ChatFindState;
  /** Top inset (e.g. mobile floating header/tab bar height) so the bar never overlaps top chrome. */
  readonly topOffset?: number;
  /** Optional portal host (such as `[data-conversation-content]`) to sit cleanly outside `.scroll`. */
  readonly portalTarget?: Element | null;
  readonly t: ChatViewSlotProps["t"];
}

const DEFAULT_ISLAND_TOP_PX = 50;
const FIND_BAR_TOP_MARGIN_PX = 12;
const FIND_BAR_FALLBACK_HEIGHT_PX = 52;
const FIND_BAR_ISLAND_GAP_PX = 12;

export function ChatFindBar({ find, topOffset = 0, portalTarget, t }: ChatFindBarProps) {
  const barRef = useRef<HTMLElement | null>(null);

  // Measure the rendered Find Bar bottom relative to the conversation region so FloatingSummaryIsland
  // stays clear across desktop tabs, mobile single/double-row headers, and 44px coarse touch controls.
  useLayoutEffect(() => {
    if (!find.open) return;
    const barEl = barRef.current;
    if (barEl === null) return;
    const region = barEl.closest<HTMLElement>('[data-cx-region="conversation"]');
    if (region === null) return;

    const syncIslandOffset = (): void => {
      const barRect = barEl.getBoundingClientRect();
      const regionRect = region.getBoundingClientRect();
      const computedTop =
        barRect.height > 0
          ? Math.ceil(barRect.bottom - regionRect.top + FIND_BAR_ISLAND_GAP_PX)
          : Math.ceil(
              topOffset +
                FIND_BAR_TOP_MARGIN_PX +
                FIND_BAR_FALLBACK_HEIGHT_PX +
                FIND_BAR_ISLAND_GAP_PX,
            );
      const nextTop = Math.max(DEFAULT_ISLAND_TOP_PX, computedTop);
      region.style.setProperty("--chat-find-island-top", `${String(nextTop)}px`);
    };

    syncIslandOffset();
    if (typeof ResizeObserver === "undefined") {
      return () => {
        region.style.removeProperty("--chat-find-island-top");
      };
    }
    const observer = new ResizeObserver(syncIslandOffset);
    observer.observe(barEl);
    observer.observe(region);
    const contentHost =
      portalTarget instanceof HTMLElement
        ? portalTarget
        : barEl.closest<HTMLElement>("[data-conversation-content]");
    if (contentHost !== null && contentHost !== region) {
      observer.observe(contentHost);
    }
    return () => {
      observer.disconnect();
      region.style.removeProperty("--chat-find-island-top");
    };
  }, [find.open, portalTarget, topOffset]);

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

  const bar = (
    <search
      ref={barRef}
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
        <UiIcon icon={Search01Icon} className={css.searchIcon} size={16} />
        <input
          ref={find.inputRef}
          type="text"
          className={css.input}
          value={find.query}
          placeholder={t("find.placeholder")}
          aria-label={t("find.placeholder")}
          spellCheck={false}
          autoComplete="off"
          onCompositionStart={() => find.setComposing(true)}
          onCompositionEnd={(event) => find.setComposing(false, event.currentTarget.value)}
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
        <span className={countClassName} role="status" aria-live="polite" data-chat-find-count="">
          {countText}
        </span>
      )}
      <div className={css.actions}>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t("find.prev")}
          title={t("find.prev")}
          data-chat-find-prev=""
          disabled={find.totalMatches <= 0 || find.searching || find.jumping}
          onClick={() => find.step(-1)}
        >
          <UiIcon icon={ArrowUp01Icon} size={16} />
        </button>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t("find.next")}
          title={t("find.next")}
          data-chat-find-next=""
          disabled={find.totalMatches <= 0 || find.searching || find.jumping}
          onClick={() => find.step(1)}
        >
          <UiIcon icon={ArrowDown01Icon} size={16} />
        </button>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t("find.close")}
          title={t("find.close")}
          data-chat-find-close=""
          onClick={find.close}
        >
          <UiIcon icon={Cancel01Icon} size={16} />
        </button>
      </div>
    </search>
  );

  return portalTarget != null ? createPortal(bar, portalTarget) : bar;
}
