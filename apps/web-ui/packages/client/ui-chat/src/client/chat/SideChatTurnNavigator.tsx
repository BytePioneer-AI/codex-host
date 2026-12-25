import { useCallback, useLayoutEffect, useMemo, useState, type RefObject } from "react";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import type { TurnNavigationItem } from "../contract/snapshot.ts";
import { TurnNavigator } from "./TurnNavigator.tsx";
import { mergeTurnRailItems } from "./turn-rail-items.ts";

const TURN_TOP_INSET_PX = 24;

/** Direct-DOM reading-line active turn probe for non-virtualized Side Chat. */
export function readSideChatVisibleTurn(
  scroller: HTMLElement | null,
  column: HTMLElement | null,
  turns: readonly TurnNavigationItem[],
): number | null {
  if (scroller === null || column === null || turns.length === 0) return null;
  const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  if (floor - scroller.scrollTop <= 4) {
    return turns.at(-1)?.turn ?? null;
  }
  const scrollerTop = scroller.getBoundingClientRect().top;
  const readingLine = scrollerTop + Math.min(96, scroller.clientHeight * 0.2);
  let lastAbove: number | null = null;
  for (const row of column.querySelectorAll<HTMLElement>(":scope > [data-chat-turn]")) {
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0) continue;
    const turn = Number(row.dataset.chatTurn);
    if (!Number.isSafeInteger(turn)) continue;
    if (rect.top <= readingLine && rect.bottom >= readingLine) {
      return turn;
    }
    if (rect.top <= readingLine) {
      lastAbove = turn;
    } else if (lastAbove !== null) {
      return lastAbove;
    } else {
      return turn;
    }
  }
  return lastAbove ?? turns.at(-1)?.turn ?? null;
}

/** Direct-DOM turn jump for non-virtualized Side Chat. */
export function scrollSideChatToTurn(
  scroller: HTMLElement | null,
  column: HTMLElement | null,
  turn: number,
): boolean {
  if (scroller === null || column === null) return false;
  const target = column.querySelector<HTMLElement>(`:scope > [data-chat-turn="${turn}"]`);
  if (target === null) return false;
  const delta =
    target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - TURN_TOP_INSET_PX;
  const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  scroller.scrollTop = Math.max(0, Math.min(floor, scroller.scrollTop + delta));
  return true;
}

/** A Side Chat only navigates its own loaded window. Its history button owns paging. */
export function SideChatTurnNavigator({
  listRef,
  columnRef,
  turns,
  t,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  columnRef: RefObject<HTMLDivElement | null>;
  turns: readonly TurnNavigationItem[];
  t: ChatViewSlotProps["t"];
}) {
  const [activeTurn, setActiveTurn] = useState<number | null>(() => turns.at(-1)?.turn ?? null);
  const items = useMemo(() => mergeTurnRailItems(turns, undefined), [turns]);

  const syncVisibleTurn = useCallback(() => {
    setActiveTurn(readSideChatVisibleTurn(listRef.current, columnRef.current, turns));
  }, [columnRef, listRef, turns]);

  useLayoutEffect(() => {
    const scroller = listRef.current;
    const column = columnRef.current;
    if (scroller === null || column === null) return;
    let rafId: number | null = null;
    const schedule = (): void => {
      if (rafId !== null) return;
      if (typeof requestAnimationFrame !== "function") {
        syncVisibleTurn();
        return;
      }
      rafId = requestAnimationFrame(() => {
        rafId = null;
        syncVisibleTurn();
      });
    };
    syncVisibleTurn();
    scroller.addEventListener("scroll", schedule, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(schedule);
      observer.observe(scroller);
      observer.observe(column);
    }
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      scroller.removeEventListener("scroll", schedule);
      observer?.disconnect();
    };
  }, [columnRef, listRef, syncVisibleTurn]);

  return (
    <TurnNavigator
      variant="side"
      scrollElementRef={listRef}
      items={items}
      activeTurn={activeTurn}
      busyTurn={null}
      onNavigate={(item) => {
        if (scrollSideChatToTurn(listRef.current, columnRef.current, item.turn)) {
          setActiveTurn(item.turn);
        }
      }}
      t={t}
    />
  );
}
