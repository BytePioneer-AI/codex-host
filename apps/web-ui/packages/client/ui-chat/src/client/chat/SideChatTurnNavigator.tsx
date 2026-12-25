import { useCallback, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import type { TurnNavigationItem } from "../contract/snapshot.ts";
import { TurnNavigator } from "./TurnNavigator.tsx";
import { mergeTurnRailItems } from "./turn-rail-items.ts";
import type { ReadOnlyScrollController } from "./use-read-only-virtualizer.ts";

const TURN_TOP_INSET_PX = 24;

export type SideChatTurnScrollController = Pick<
  ReadOnlyScrollController,
  "virtualized" | "getVisibleTurn" | "scrollToTurn" | "cancelPendingAlign"
>;

function queryTurnRows(column: HTMLElement): HTMLElement[] {
  const rows: HTMLElement[] = [];
  for (const child of Array.from(column.children)) {
    const el = child as HTMLElement;
    if (el.hidden) continue;
    if (el.hasAttribute("data-chat-turn")) {
      rows.push(el);
      continue;
    }
    if (el.hasAttribute("data-index")) {
      const inner = el.firstElementChild as HTMLElement | null;
      if (inner !== null && !inner.hidden && inner.hasAttribute("data-chat-turn")) {
        rows.push(inner);
      }
    }
  }
  return rows;
}

/** Reading-line active turn probe supporting both virtualized and direct-DOM Side Chat. */
export function readSideChatVisibleTurn(
  scroller: HTMLElement | null,
  column: HTMLElement | null,
  turns: readonly TurnNavigationItem[],
  controller?: SideChatTurnScrollController | null,
): number | null {
  if (controller) {
    return controller.getVisibleTurn(turns);
  }
  if (scroller === null || column === null || turns.length === 0) return null;
  const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  if (floor - scroller.scrollTop <= 4) {
    return turns.at(-1)?.turn ?? null;
  }
  const scrollerTop = scroller.getBoundingClientRect().top;
  const readingLine = scrollerTop + Math.min(96, scroller.clientHeight * 0.2);
  let lastAbove: number | null = null;
  for (const row of queryTurnRows(column)) {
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

/** Turn jump supporting both virtualized (unmounted-row safe) and direct-DOM Side Chat. */
export function scrollSideChatToTurn(
  scroller: HTMLElement | null,
  column: HTMLElement | null,
  turn: number,
  options?: {
    readonly controller?: SideChatTurnScrollController | null | undefined;
    readonly anchorKey?: string | undefined;
    readonly onAligned?: (() => void) | undefined;
  },
): boolean {
  if (options?.controller) {
    return options.controller.scrollToTurn(turn, {
      insetPx: TURN_TOP_INSET_PX,
      anchorKey: options.anchorKey,
      onAligned: options.onAligned,
    });
  }
  if (scroller === null || column === null) return false;
  const target = queryTurnRows(column).find((row) => Number(row.dataset.chatTurn) === turn) ?? null;
  if (target === null) return false;
  const delta =
    target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - TURN_TOP_INSET_PX;
  const floor = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  scroller.scrollTop = Math.max(0, Math.min(floor, scroller.scrollTop + delta));
  options?.onAligned?.();
  return true;
}

/** A Side Chat only navigates its own loaded window. Its history button owns paging. */
export function SideChatTurnNavigator({
  listRef,
  columnRef,
  scrollControllerRef,
  turns,
  t,
}: {
  listRef: RefObject<HTMLDivElement | null>;
  columnRef: RefObject<HTMLDivElement | null>;
  scrollControllerRef?: RefObject<SideChatTurnScrollController | null> | undefined;
  turns: readonly TurnNavigationItem[];
  t: ChatViewSlotProps["t"];
}) {
  const [activeTurn, setActiveTurn] = useState<number | null>(() => turns.at(-1)?.turn ?? null);
  const pendingTargetTurnRef = useRef<number | null>(null);
  const items = useMemo(() => mergeTurnRailItems(turns, undefined), [turns]);

  const syncVisibleTurn = useCallback(() => {
    if (pendingTargetTurnRef.current !== null) return;
    setActiveTurn(
      readSideChatVisibleTurn(
        listRef.current,
        columnRef.current,
        turns,
        scrollControllerRef?.current ?? null,
      ),
    );
  }, [columnRef, listRef, scrollControllerRef, turns]);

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
    const clearPendingJump = (): void => {
      pendingTargetTurnRef.current = null;
    };
    syncVisibleTurn();
    scroller.addEventListener("scroll", schedule, { passive: true });
    scroller.addEventListener("wheel", clearPendingJump, { passive: true });
    scroller.addEventListener("touchstart", clearPendingJump, { passive: true });
    scroller.addEventListener("pointerdown", clearPendingJump, { passive: true });
    scroller.addEventListener("keydown", clearPendingJump, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(schedule);
      observer.observe(scroller);
      observer.observe(column);
    }
    return () => {
      pendingTargetTurnRef.current = null;
      if (rafId !== null) cancelAnimationFrame(rafId);
      scroller.removeEventListener("scroll", schedule);
      scroller.removeEventListener("wheel", clearPendingJump);
      scroller.removeEventListener("touchstart", clearPendingJump);
      scroller.removeEventListener("pointerdown", clearPendingJump);
      scroller.removeEventListener("keydown", clearPendingJump);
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
        pendingTargetTurnRef.current = item.turn;
        const navigated = scrollSideChatToTurn(listRef.current, columnRef.current, item.turn, {
          controller: scrollControllerRef?.current ?? null,
          anchorKey: item.anchor.kind === "loaded" ? item.anchor.anchorKey : undefined,
          onAligned: () => {
            if (pendingTargetTurnRef.current === item.turn) {
              pendingTargetTurnRef.current = null;
              setActiveTurn(item.turn);
            }
          },
        });
        if (navigated) {
          setActiveTurn(item.turn);
        } else {
          pendingTargetTurnRef.current = null;
        }
      }}
      t={t}
    />
  );
}
