import { useLayoutEffect, useRef, type RefObject } from "react";
import type {
  SessionEventSource,
  SessionEventWindow,
} from "@deepseek-ai/dsh-api-session-controller/client";

function turnCount(window: SessionEventWindow): number {
  return window.entries.reduce((n, { event }) => n + Number(event.type === "turn/start"), 0);
}

/** A preview has its own viewport, separate from both the room and the main conversation. */
export function usePreviewScroll(
  listRef: RefObject<HTMLDivElement | null>,
  columnRef: RefObject<HTMLDivElement | null>,
  source: SessionEventSource | undefined,
  loadEarlier: (() => void | Promise<void>) | undefined,
  autoLoad: boolean,
): void {
  const auto = useRef(autoLoad);
  auto.current = autoLoad;
  useLayoutEffect(() => {
    const list = listRef.current;
    const column = columnRef.current;
    if (!source || !list || !column || !loadEarlier) return;
    let following = true;
    let previousTop = 0;
    let beforePrepend: number | undefined;
    let restore: { top: number; turns: number } | undefined;
    let frame = 0;
    let current = source.getSnapshot();

    const align = () => {
      if (restore) {
        list.scrollTop = restore.top;
      } else if (beforePrepend !== undefined) {
        list.scrollTop = list.scrollHeight - beforePrepend;
        beforePrepend = undefined;
        following = list.scrollHeight - list.clientHeight - list.scrollTop <= 4;
      } else if (following) {
        list.scrollTop = list.scrollHeight;
      }
      previousTop = list.scrollTop;
    };
    const onScroll = () => {
      const top = Math.max(0, list.scrollTop);
      if (top === previousTop) return;
      following = list.scrollHeight - list.clientHeight - top <= 4;
      if (!following && top < previousTop && top <= 16 && auto.current) void loadEarlier();
      previousTop = top;
    };

    // A final answer can replace the live item, reopening the Host window at its
    // latest page. Refill only the already-read depth, never reuse old cursor IDs.
    const restoreDepth = async (anchor: NonNullable<typeof restore>) => {
      while (restore === anchor && current.hasMore) {
        const count = turnCount(current);
        if (count >= anchor.turns) break;
        await loadEarlier();
        if (turnCount(current) <= count) break;
      }
      if (restore !== anchor) return;
      frame = requestAnimationFrame(() => {
        align();
        restore = undefined;
      });
    };
    const cancelRestore = () => {
      restore = undefined;
      cancelAnimationFrame(frame);
    };
    const unsubscribe = source.subscribe(() => {
      const previous = current;
      current = source.getSnapshot();
      if (current.change.kind === "prepend" && !restore) {
        beforePrepend = list.scrollHeight - list.scrollTop;
        following = false;
      } else if (
        current.change.kind === "replace" &&
        !following &&
        current.hasMore &&
        turnCount(current) < turnCount(previous)
      ) {
        cancelRestore();
        const anchor = { top: list.scrollTop, turns: turnCount(previous) };
        restore = anchor;
        frame = requestAnimationFrame(() => void restoreDepth(anchor));
      }
    });
    align();
    list.addEventListener("scroll", onScroll, { passive: true });
    list.addEventListener("wheel", cancelRestore, { passive: true });
    list.addEventListener("touchstart", cancelRestore, { passive: true });
    const observer = new ResizeObserver(align);
    observer.observe(list);
    observer.observe(column);
    return () => {
      cancelRestore();
      observer.disconnect();
      list.removeEventListener("scroll", onScroll);
      list.removeEventListener("wheel", cancelRestore);
      list.removeEventListener("touchstart", cancelRestore);
      unsubscribe();
    };
  }, [listRef, columnRef, source, loadEarlier]);
}
