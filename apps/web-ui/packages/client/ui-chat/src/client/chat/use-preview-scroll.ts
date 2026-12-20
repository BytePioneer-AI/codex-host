import { useLayoutEffect, useRef, type RefObject } from "react";
import type {
  SessionEventSource,
  SessionEventWindow,
} from "@deepseek-ai/dsh-api-session-controller/client";

function turnCount(window: SessionEventWindow): number {
  return window.entries.reduce((n, { event }) => n + Number(event.type === "turn/start"), 0);
}

function earliestTurn(window: SessionEventWindow): number | undefined {
  let min: number | undefined;
  for (const { event } of window.entries) {
    if (event.type !== "turn/start") continue;
    const turn = event.data.turn;
    if (min === undefined || turn < min) min = turn;
  }
  return min;
}

export interface PreviewScrollAnchor {
  readonly top: number;
  readonly turns: number;
  readonly anchorKey?: string | undefined;
  readonly anchorOffset?: number | undefined;
  readonly turn?: number | undefined;
  readonly turnOffset?: number | undefined;
}

function parseTurnAttr(element: HTMLElement): number | undefined {
  const raw = element.dataset.chatTurn;
  if (raw === undefined || raw === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function directRows(column: HTMLElement): HTMLElement[] {
  const rows: HTMLElement[] = [];
  for (const child of Array.from(column.children)) {
    if (child instanceof HTMLElement && !child.hidden) rows.push(child);
  }
  return rows;
}

/** Capture the top visible row and turn in the preview viewport before a window replace commits. */
export function capturePreviewScrollAnchor(
  list: HTMLElement,
  column: HTMLElement,
  turns: number,
): PreviewScrollAnchor {
  const listTop = list.getBoundingClientRect().top;
  const rows = directRows(column);
  for (const row of rows) {
    const anchorKey = row.dataset.chatAnchorKey;
    const turn = parseTurnAttr(row);
    if (!anchorKey && turn === undefined) continue;
    const bounds = row.getBoundingClientRect();
    if (bounds.bottom <= listTop || bounds.height <= 0) continue;
    let turnOffset: number | undefined;
    if (turn !== undefined) {
      const firstOfTurn = rows.find((candidate) => parseTurnAttr(candidate) === turn) ?? row;
      turnOffset = firstOfTurn.getBoundingClientRect().top - listTop;
    }
    return {
      top: list.scrollTop,
      turns,
      ...(anchorKey ? { anchorKey, anchorOffset: bounds.top - listTop } : {}),
      ...(turn !== undefined ? { turn, turnOffset } : {}),
    };
  }
  return { top: list.scrollTop, turns };
}

/** Align `list` to a previously captured row or turn, independent of extra prepended turns. */
export function alignToPreviewScrollAnchor(
  list: HTMLElement,
  column: HTMLElement,
  anchor: PreviewScrollAnchor,
): boolean {
  const listTop = list.getBoundingClientRect().top;
  const rows = directRows(column);
  if (anchor.anchorKey !== undefined && anchor.anchorOffset !== undefined) {
    const exact = rows.find((row) => row.dataset.chatAnchorKey === anchor.anchorKey);
    if (exact !== undefined) {
      const delta = exact.getBoundingClientRect().top - listTop - anchor.anchorOffset;
      if (Math.abs(delta) > 0.5) list.scrollTop += delta;
      return true;
    }
  }
  if (anchor.turn !== undefined && anchor.turnOffset !== undefined) {
    const turnRows = rows.filter((row) => parseTurnAttr(row) === anchor.turn);
    const first = turnRows[0];
    const last = turnRows[turnRows.length - 1];
    if (first !== undefined && last !== undefined) {
      const firstTop = first.getBoundingClientRect().top;
      const readingPoint = firstTop - anchor.turnOffset;
      const target = readingPoint < last.getBoundingClientRect().bottom ? readingPoint : firstTop;
      const delta = target - listTop;
      if (Math.abs(delta) > 0.5) list.scrollTop += delta;
      return true;
    }
  }
  return false;
}

function reachedAnchor(window: SessionEventWindow, anchor: PreviewScrollAnchor): boolean {
  if (anchor.turn !== undefined) {
    const min = earliestTurn(window);
    return min !== undefined && min <= anchor.turn;
  }
  return turnCount(window) >= anchor.turns;
}

export interface PreviewScrollAttachment {
  setAutoLoad(value: boolean): void;
  setLoadingOlder(value: boolean): void;
  dispose(): void;
}

export function attachPreviewScroll(params: {
  readonly list: HTMLElement;
  readonly column: HTMLElement;
  readonly source: SessionEventSource;
  readonly loadEarlier: () => void | Promise<void>;
  readonly autoLoad: boolean;
  readonly loadingOlder: boolean;
}): PreviewScrollAttachment {
  const { list, column, source, loadEarlier } = params;
  let autoLoad = params.autoLoad;
  let loadingOlder = params.loadingOlder;
  let following = true;
  let previousTop = 0;
  let beforePrepend: number | undefined;
  let restore: PreviewScrollAnchor | undefined;
  let frame = 0;
  let current = source.getSnapshot();
  let inFlightLoad: Promise<void> | undefined;
  const idleWaiters = new Set<() => void>();

  const wakeIdleWaiters = () => {
    if (idleWaiters.size === 0) return;
    const waiters = [...idleWaiters];
    idleWaiters.clear();
    for (const wake of waiters) wake();
  };

  const waitUntilNotLoadingOlder = (): Promise<void> => {
    if (!loadingOlder) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const done = () => {
        idleWaiters.delete(done);
        resolve();
      };
      idleWaiters.add(done);
    });
  };

  const runLoadEarlier = (): Promise<void> => {
    const pending = Promise.resolve(loadEarlier());
    inFlightLoad = pending;
    void pending.finally(() => {
      if (inFlightLoad === pending) inFlightLoad = undefined;
    });
    return pending;
  };

  const align = () => {
    if (restore) {
      if (!alignToPreviewScrollAnchor(list, column, restore)) {
        list.scrollTop = restore.top;
      }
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
    if (restore) {
      previousTop = top;
      return;
    }
    following = list.scrollHeight - list.clientHeight - top <= 4;
    if (!following && top < previousTop && top <= 16 && autoLoad) void runLoadEarlier();
    previousTop = top;
  };

  const cancelRestore = () => {
    restore = undefined;
    cancelAnimationFrame(frame);
    wakeIdleWaiters();
  };

  // A final answer can replace the live item, reopening the Host window at its
  // latest page. Refill until the anchored turn returns and align to it rather
  // than reusing raw pixel offsets or cursor IDs.
  const restoreDepth = async (anchor: PreviewScrollAnchor) => {
    try {
      while (restore === anchor && current.hasMore && !reachedAnchor(current, anchor)) {
        if (inFlightLoad !== undefined) {
          await inFlightLoad;
          if (restore !== anchor) return;
          if (!current.hasMore || reachedAnchor(current, anchor)) break;
        }
        if (loadingOlder) {
          await waitUntilNotLoadingOlder();
          if (restore !== anchor) return;
          if (!current.hasMore || reachedAnchor(current, anchor)) break;
        }
        const beforeRevision = current.revision;
        const beforeCount = current.entries.length;
        await runLoadEarlier();
        if (restore !== anchor) return;
        if (current.revision === beforeRevision && current.entries.length <= beforeCount) {
          if (loadingOlder) continue;
          break;
        }
      }
    } catch {
      // Best-effort history refill; fall through to final alignment and clear restore.
    }
    if (restore !== anchor) return;
    frame = requestAnimationFrame(() => {
      if (restore !== anchor) return;
      align();
      following = list.scrollHeight - list.clientHeight - list.scrollTop <= 4;
      previousTop = list.scrollTop;
      restore = undefined;
    });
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
      (restore ? !reachedAnchor(current, restore) : turnCount(current) < turnCount(previous))
    ) {
      const preserved = restore ?? capturePreviewScrollAnchor(list, column, turnCount(previous));
      cancelRestore();
      const anchor: PreviewScrollAnchor = { ...preserved };
      restore = anchor;
      frame = requestAnimationFrame(() => void restoreDepth(anchor));
    }
  });

  align();
  list.addEventListener("scroll", onScroll, { passive: true });
  list.addEventListener("wheel", cancelRestore, { passive: true });
  list.addEventListener("touchstart", cancelRestore, { passive: true });
  list.addEventListener("pointerdown", cancelRestore, { passive: true });
  list.addEventListener("keydown", cancelRestore, { passive: true });
  const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(align);
  observer?.observe(list);
  observer?.observe(column);

  return {
    setAutoLoad(value: boolean) {
      autoLoad = value;
    },
    setLoadingOlder(value: boolean) {
      loadingOlder = value;
      if (!loadingOlder) wakeIdleWaiters();
    },
    dispose() {
      cancelRestore();
      observer?.disconnect();
      list.removeEventListener("scroll", onScroll);
      list.removeEventListener("wheel", cancelRestore);
      list.removeEventListener("touchstart", cancelRestore);
      list.removeEventListener("pointerdown", cancelRestore);
      list.removeEventListener("keydown", cancelRestore);
      unsubscribe();
    },
  };
}

/** A preview has its own viewport, separate from both the room and the main conversation. */
export function usePreviewScroll(
  listRef: RefObject<HTMLDivElement | null>,
  columnRef: RefObject<HTMLDivElement | null>,
  source: SessionEventSource | undefined,
  loadEarlier: (() => void | Promise<void>) | undefined,
  autoLoad: boolean,
  loadingOlder = false,
): void {
  const attachmentRef = useRef<PreviewScrollAttachment | null>(null);
  const latestRef = useRef({ autoLoad, loadingOlder });

  useLayoutEffect(() => {
    latestRef.current = { autoLoad, loadingOlder };
    attachmentRef.current?.setAutoLoad(autoLoad);
    attachmentRef.current?.setLoadingOlder(loadingOlder);
  }, [autoLoad, loadingOlder]);

  useLayoutEffect(() => {
    const list = listRef.current;
    const column = columnRef.current;
    if (!source || !list || !column || !loadEarlier) return;
    const attachment = attachPreviewScroll({
      list,
      column,
      source,
      loadEarlier,
      autoLoad: latestRef.current.autoLoad,
      loadingOlder: latestRef.current.loadingOlder,
    });
    attachmentRef.current = attachment;
    return () => {
      if (attachmentRef.current === attachment) attachmentRef.current = null;
      attachment.dispose();
    };
  }, [listRef, columnRef, source, loadEarlier]);
}
