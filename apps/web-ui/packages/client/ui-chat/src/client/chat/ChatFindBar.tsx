/**
 * 会话内搜索浮动栏组件：
 * 锚定在对话工作区最右上角，采用紧凑两行布局（搜索输入 + 大小写开关/关闭，上下导航 + 命中计数），
 * 并在超长会话存在未加载更早历史命中时展示直达提示与跳转入口。
 */
import type { CSSProperties, KeyboardEvent, ReactNode, RefObject } from "react";
import clsx from "clsx";
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconSearchOutlineRegular,
  Tooltip,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import css from "./ChatFindBar.module.css";

export interface ChatFindBarProps {
  readonly query: string;
  readonly matchCase: boolean;
  readonly localMatchCount: number;
  readonly matchCount: number;
  readonly activeIndex: number;
  readonly truncated: boolean;
  readonly hasOlder: boolean;
  readonly loadingOlder: boolean;
  readonly olderMatchCount: number;
  readonly searchingOlder: boolean;
  readonly olderSearchFailed: boolean;
  readonly jumpingOlder: boolean;
  readonly topOffset?: number | undefined;
  readonly inputRef: RefObject<HTMLInputElement | null>;
  readonly onQueryChange: (query: string) => void;
  readonly onComposingChange: (composing: boolean, committedValue?: string) => void;
  readonly onToggleMatchCase: () => void;
  readonly onNext: () => void;
  readonly onPrev: () => void;
  readonly onClose: () => void;
  readonly onJumpOlder?: (() => void) | undefined;
  readonly onLoadOlder?: (() => void) | undefined;
  readonly t: ChatViewSlotProps["t"];
}

/** 渲染右上角会话内搜索浮窗。 */
export function ChatFindBar({
  query,
  matchCase,
  localMatchCount,
  matchCount,
  activeIndex,
  truncated,
  hasOlder,
  loadingOlder,
  olderMatchCount,
  searchingOlder,
  olderSearchFailed,
  jumpingOlder,
  topOffset = 0,
  inputRef,
  onQueryChange,
  onComposingChange,
  onToggleMatchCase,
  onNext,
  onPrev,
  onClose,
  onJumpOlder,
  onLoadOlder,
  t,
}: ChatFindBarProps): ReactNode {
  const hasQuery = query.length > 0;
  const noMatches = hasQuery && matchCount === 0 && !searchingOlder;
  const totalLabel = truncated ? `${matchCount}+` : String(matchCount);
  const countLabel = !hasQuery
    ? ""
    : matchCount === 0
      ? searchingOlder
        ? t("chat.find.searchingOlder")
        : t("chat.find.noResults")
      : localMatchCount === 0
        ? t("chat.find.olderOnlyCount", { total: totalLabel })
        : t("chat.find.count", { current: activeIndex + 1, total: totalLabel });

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (matchCount === 0 || jumpingOlder) return;
      if (event.shiftKey) onPrev();
      else onNext();
    }
  };

  const barStyle =
    topOffset > 0 ? ({ "--chat-find-top-offset": `${topOffset}px` } as CSSProperties) : undefined;

  // 决定是否展示底部的更早历史状态行：无未加载命中且扫描正常完成时隐藏，保持浮窗简洁。
  const showOlderFooter =
    hasQuery &&
    (jumpingOlder || searchingOlder || olderMatchCount > 0 || (hasOlder && olderSearchFailed));

  return (
    <div
      className={css.bar}
      style={barStyle}
      role="search"
      aria-label={t("chat.find.ariaLabel")}
      data-chat-find-bar=""
    >
      <div className={css.inputRow}>
        <IconSearchOutlineRegular size={14} className={css.searchIcon} />
        <input
          ref={inputRef}
          type="text"
          className={css.input}
          value={query}
          placeholder={t("chat.find.placeholder")}
          aria-label={t("chat.find.ariaLabel")}
          data-chat-find-input=""
          onChange={(event) => onQueryChange(event.target.value)}
          onCompositionStart={() => onComposingChange(true)}
          onCompositionEnd={(event) => onComposingChange(false, event.currentTarget.value)}
          onKeyDown={handleKeyDown}
        />
        <Tooltip label={t("chat.find.matchCase")} side="bottom" delayMs={400}>
          <button
            type="button"
            className={css.caseButton}
            aria-label={t("chat.find.matchCase")}
            aria-pressed={matchCase}
            data-chat-find-case=""
            onClick={onToggleMatchCase}
          >
            Aa
          </button>
        </Tooltip>
        <Tooltip label={t("chat.find.close")} side="bottom" delayMs={400}>
          <button
            type="button"
            className={css.iconButton}
            aria-label={t("chat.find.close")}
            data-chat-find-close=""
            onClick={onClose}
          >
            <IconCloseOutlineRegular size={14} />
          </button>
        </Tooltip>
      </div>
      <div className={css.navRow}>
        <div className={css.navControls}>
          <Tooltip label={t("chat.find.previous")} side="bottom" delayMs={400}>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("chat.find.previous")}
              disabled={matchCount === 0 || jumpingOlder}
              data-chat-find-prev=""
              onClick={onPrev}
            >
              <IconChevronUpOutlineRegular size={15} />
            </button>
          </Tooltip>
          <Tooltip label={t("chat.find.next")} side="bottom" delayMs={400}>
            <button
              type="button"
              className={css.iconButton}
              aria-label={t("chat.find.next")}
              disabled={matchCount === 0 || jumpingOlder}
              data-chat-find-next=""
              onClick={onNext}
            >
              <IconChevronDownOutlineRegular size={15} />
            </button>
          </Tooltip>
        </div>
        {hasQuery && (
          <span
            className={clsx(css.count, noMatches && css.countEmpty)}
            aria-live="polite"
            data-chat-find-count=""
          >
            {countLabel}
          </span>
        )}
      </div>
      {showOlderFooter && (
        <div className={css.partialNote} data-chat-find-partial="">
          {jumpingOlder ? (
            <span>{t("chat.find.jumpingOlder")}</span>
          ) : olderMatchCount > 0 ? (
            <>
              <span>{t("chat.find.olderHint", { count: olderMatchCount })}</span>
              {onJumpOlder !== undefined && (
                <button
                  type="button"
                  className={css.loadOlderAction}
                  data-chat-find-jump-older=""
                  onClick={onJumpOlder}
                >
                  {t("chat.find.jumpOlder")}
                </button>
              )}
            </>
          ) : searchingOlder ? (
            <span>{t("chat.find.searchingOlder")}</span>
          ) : (
            <>
              <span>{t("chat.find.loadedOnlyHint")}</span>
              {onLoadOlder !== undefined && (
                <button
                  type="button"
                  className={css.loadOlderAction}
                  disabled={loadingOlder}
                  data-chat-find-load-older=""
                  onClick={onLoadOlder}
                >
                  {loadingOlder ? t("chat.loadingOlder") : t("chat.loadOlder")}
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}
