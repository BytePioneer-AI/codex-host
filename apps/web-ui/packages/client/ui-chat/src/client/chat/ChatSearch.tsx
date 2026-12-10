import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { SessionSeq } from "@deepseek-ai/dsh-session/types";
import {
  IconChevronDownOutlineRegular,
  IconChevronUpOutlineRegular,
  IconCloseOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineMedium,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import { highlightResponseRanges } from "./ResponseAnnotationMarks.tsx";
import {
  normalizeSearchText,
  searchChatMessages,
  searchMessageRanges,
  revealSearchRow,
  scrollSearchRange,
  searchShortcutOwner,
  type ChatSearchMatch,
} from "./chat-search.ts";
import css from "./ChatSearch.module.css";

interface ChatSearchProps {
  readonly sessionId: string;
  readonly column: RefObject<HTMLElement | null>;
  readonly useChat: ChatViewSlotProps["useChat"];
  readonly hasMore: boolean;
  readonly loadingOlder: boolean;
  readonly historyReady: boolean;
  readonly loadThrough: ChatViewSlotProps["loadThrough"];
  readonly reveal: (match: ChatSearchMatch | null) => void;
  readonly land: (match: ChatSearchMatch) => void;
  readonly t: ChatViewSlotProps["t"];
}

/** Per-chat find bar shared by the browser and the CodexHost desktop window. */
export function ChatSearch({
  sessionId,
  column,
  useChat,
  hasMore,
  loadingOlder,
  historyReady,
  loadThrough,
  reveal,
  land,
  t,
}: ChatSearchProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<ChatSearchMatch | null>(null);
  const [retry, setRetry] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const slot = useRef<HTMLDivElement>(null);
  const focusReturn = useRef<HTMLElement | null>(null);
  const attemptedHead = useRef<string | null>(null);
  const callbacks = useRef({ reveal, land });
  callbacks.current = { reveal, land };
  const snapshot = useChat((value) => (open ? value : null));
  const term = normalizeSearchText(query);
  const matches = useMemo(() => searchChatMessages(snapshot, term), [snapshot, term]);
  const selectedIndex =
    selected === null
      ? -1
      : matches.findIndex(
          (match) => match.nodeKey === selected.nodeKey && match.ordinal === selected.ordinal,
        );
  const index = matches.length === 0 ? -1 : Math.max(0, selectedIndex);
  const active = matches[index];
  const firstSeq = snapshot?.order[0];

  const show = (): void => {
    if (!open) {
      const focused = document.activeElement;
      focusReturn.current = focused instanceof HTMLElement ? focused : null;
    }
    setOpen(true);
    input.current?.focus();
    input.current?.select();
  };
  const close = (): void => {
    setOpen(false);
    setQuery("");
    setSelected(null);
    attemptedHead.current = null;
    if (focusReturn.current?.isConnected) {
      focusReturn.current.focus({ preventScroll: true });
    }
  };
  const move = (direction: number): void => {
    if (matches.length > 0) {
      setSelected(matches[(index + direction + matches.length) % matches.length]!);
    }
  };
  const controls = useRef({ show, close, move });
  controls.current = { show, close, move };

  useEffect(() => {
    if (open) {
      input.current?.focus();
      input.current?.select();
    }
  }, [open]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const owner = slot.current?.closest("[data-chat-search-owner]");
      if (
        owner == null ||
        event.defaultPrevented ||
        event.isComposing ||
        searchShortcutOwner(event.target) !== owner
      ) {
        return;
      }
      if (
        event.metaKey !== event.ctrlKey &&
        !event.altKey &&
        !event.shiftKey &&
        event.key.toLowerCase() === "f"
      ) {
        event.preventDefault();
        event.stopPropagation();
        controls.current.show();
      } else if (
        open &&
        event.key === "Escape" &&
        !Array.from(
          document.querySelectorAll(
            '[role="menu"], [role="listbox"], [role="dialog"], dialog[open]',
          ),
        ).some((element) => element.getClientRects().length > 0)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        controls.current.close();
      } else if (open && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "g") {
        event.preventDefault();
        event.stopImmediatePropagation();
        controls.current.move(event.shiftKey ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  useEffect(() => {
    if (!open || term === "" || !hasMore || loadingOlder || !historyReady) {
      return;
    }
    const attempt = `${sessionId}:${firstSeq ?? ""}:${retry}`;
    if (attemptedHead.current === attempt) {
      return;
    }
    attemptedHead.current = attempt;
    void loadThrough(SessionSeq(0)).catch(() => undefined);
  }, [open, term, hasMore, loadingOlder, historyReady, firstSeq, loadThrough, retry, sessionId]);

  useEffect(() => {
    if (!open || active === undefined) {
      return;
    }
    callbacks.current.reveal(active);
    return () => {
      callbacks.current.reveal(null);
    };
  }, [open, active?.nodeKey]);

  useEffect(() => {
    if (!open || active === undefined) {
      return;
    }
    let frame = 0;
    let attempts = 0;
    const locate = (): void => {
      const rows = column.current?.querySelectorAll<HTMLElement>("[data-chat-node-key]");
      const row = Array.from(rows ?? []).find(
        (item) =>
          item.dataset.chatNodeKey === active.nodeKey &&
          item.querySelector("[data-chat-search-text], [data-group-context-message]"),
      );
      if (row !== undefined) {
        const revealing = revealSearchRow(row);
        const range = revealing ? undefined : searchMessageRanges(row, term)[active.ordinal];
        if (range !== undefined && range.getBoundingClientRect().height > 0) {
          callbacks.current.land(active);
          scrollSearchRange(range, row.closest("[data-conversation-content]") ?? column.current);
          return;
        }
      }
      attempts += 1;
      if (attempts < 60) {
        frame = requestAnimationFrame(locate);
      }
    };
    frame = requestAnimationFrame(locate);
    return () => {
      cancelAnimationFrame(frame);
    };
  }, [open, active?.nodeKey, active?.ordinal, term, column]);

  useEffect(() => {
    const root = column.current;
    if (!open || term === "" || root === null) {
      return;
    }
    let clear = (): void => {};
    let frame = 0;
    const paint = (): void => {
      frame = 0;
      clear();
      const ranges: Range[] = [];
      let currentRange: Range | undefined;
      for (const row of root.querySelectorAll<HTMLElement>("[data-chat-node-key]")) {
        const found = searchMessageRanges(row, term);
        ranges.push(...found);
        if (row.dataset.chatNodeKey === active?.nodeKey) {
          currentRange = found[active.ordinal];
        }
      }
      const clearAll = highlightResponseRanges(ranges, "codexhost-chat-search", 2);
      const clearActive = highlightResponseRanges(
        currentRange ? [currentRange] : [],
        "codexhost-chat-search-active",
        3,
      );
      clear = () => {
        clearAll();
        clearActive();
      };
    };
    const schedule = (): void => {
      if (frame === 0) {
        frame = requestAnimationFrame(paint);
      }
    };
    const observer = new MutationObserver(schedule);
    observer.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["hidden", "data-chat-virtualized"],
    });
    paint();
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      clear();
    };
  }, [open, term, active?.nodeKey, active?.ordinal, column]);

  const busy = loadingOlder || !historyReady;
  return (
    <div ref={slot} className={css.slot} data-chat-search>
      {open && (
        <div className={css.panel} role="search" aria-label={t("chat.search.label")}>
          <div className={css.query}>
            <IconSearchOutlineMedium />
            <input
              ref={input}
              value={query}
              aria-label={t("chat.search.label")}
              placeholder={t("chat.search.placeholder")}
              onChange={(event) => {
                setQuery(event.target.value);
                setSelected(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  move(event.shiftKey ? -1 : 1);
                }
              }}
            />
            <button type="button" onClick={close} aria-label={t("chat.search.close")}>
              <IconCloseOutlineRegular />
            </button>
          </div>
          <div className={css.results}>
            <button
              type="button"
              onClick={() => move(-1)}
              disabled={index < 0}
              aria-label={t("chat.search.previous")}
            >
              <IconChevronUpOutlineRegular />
            </button>
            <button
              type="button"
              onClick={() => move(1)}
              disabled={index < 0}
              aria-label={t("chat.search.next")}
            >
              <IconChevronDownOutlineRegular />
            </button>
            <span role="status">
              {busy
                ? t("chat.search.loading")
                : term === ""
                  ? t("chat.search.hint")
                  : hasMore
                    ? t("chat.search.partial", { count: matches.length })
                    : t("chat.search.count", { current: index + 1, total: matches.length })}
            </span>
            {term !== "" && hasMore && !busy && (
              <button
                type="button"
                onClick={() => setRetry((value) => value + 1)}
                aria-label={t("chat.retryOlder")}
              >
                <IconRefreshOutlineRegular />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
