import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import type {
  SessionEventSource,
  SessionEventWindow,
} from "@deepseek-ai/dsh-api-session-controller/client";
import {
  findReadOnlyAnchorRowIndex,
  type ReadOnlyScrollController,
} from "./use-read-only-virtualizer.ts";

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

export type PreviewScrollController = Pick<
  ReadOnlyScrollController,
  | "virtualized"
  | "rowIndex"
  | "getVisibleRowAtOffset"
  | "scrollToAnchorKey"
  | "scrollToTurn"
  | "scrollToBottom"
  | "remeasure"
  | "cancelPendingAlign"
>;

interface PendingPrependAnchor {
  readonly anchor: PreviewScrollAnchor;
  readonly distanceFromBottom: number;
  readonly previousRowCount: number;
  readonly previousAnchorIndex: number;
  readonly virtualizedAtCapture: boolean;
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
    const el = child as HTMLElement;
    if (el.hidden) continue;
    if (el.hasAttribute("data-virtual-spacer")) continue;
    if (el.hasAttribute("data-index")) {
      const inner = el.firstElementChild as HTMLElement | null;
      if (inner !== null && !inner.hidden) {
        rows.push(inner);
      } else {
        rows.push(el);
      }
      continue;
    }
    rows.push(el);
  }
  return rows;
}

/** Capture the top visible row and turn in the preview viewport before a window replace or prepend commits. */
export function capturePreviewScrollAnchor(
  list: HTMLElement,
  column: HTMLElement,
  turns: number,
  controller?: PreviewScrollController | null,
): PreviewScrollAnchor {
  if (controller?.virtualized) {
    const visible = controller.getVisibleRowAtOffset(0);
    if (visible !== null) {
      return {
        top: list.scrollTop,
        turns,
        anchorKey: visible.anchorKey,
        anchorOffset: visible.offsetFromViewportTop,
        ...(visible.turn !== null
          ? {
              turn: visible.turn,
              turnOffset: visible.turnOffsetFromViewportTop ?? visible.offsetFromViewportTop,
            }
          : {}),
      };
    }
  }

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
  controller?: PreviewScrollController | null,
): boolean {
  if (controller?.virtualized) {
    if (anchor.anchorKey !== undefined && anchor.anchorOffset !== undefined) {
      if (controller.scrollToAnchorKey(anchor.anchorKey, anchor.anchorOffset)) {
        return true;
      }
    }
    if (anchor.turn !== undefined && anchor.turnOffset !== undefined) {
      if (
        controller.scrollToTurn(anchor.turn, { offsetInTurnPx: Math.max(0, -anchor.turnOffset) })
      ) {
        return true;
      }
    }
    return false;
  }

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
  /** Exit tail-following and guard programmatic jumps against eager loadEarlier triggers. */
  pauseFollowing(): void;
  /** End the programmatic-scroll guard after post-mount alignment settles. */
  endProgrammaticScroll(): void;
  /** Reconcile after React commits virtual row or size changes. */
  notifyLayout(): void;
  dispose(): void;
}

export function attachPreviewScroll(params: {
  readonly list: HTMLElement;
  readonly column: HTMLElement;
  readonly source: SessionEventSource;
  readonly loadEarlier: () => void | Promise<void>;
  readonly autoLoad: boolean;
  readonly loadingOlder: boolean;
  readonly controllerRef?: RefObject<PreviewScrollController | null> | undefined;
  readonly followingRef?: { current: boolean } | undefined;
}): PreviewScrollAttachment {
  const { list, column, source, loadEarlier, controllerRef, followingRef } = params;
  let autoLoad = params.autoLoad;
  let loadingOlder = params.loadingOlder;
  let following = true;
  if (followingRef) followingRef.current = true;
  let programmaticScroll = false;
  let internalAligning = false;
  let previousTop = 0;
  let pendingPrepend: PendingPrependAnchor | undefined;
  let restore: PreviewScrollAnchor | undefined;
  let frame = 0;
  let current = source.getSnapshot();
  let inFlightLoad: Promise<void> | undefined;
  let lastObservedWidth = Math.round(column.getBoundingClientRect().width);
  const idleWaiters = new Set<() => void>();

  const setFollowing = (next: boolean): void => {
    following = next;
    if (followingRef) followingRef.current = next;
  };

  const currentController = (): PreviewScrollController | null => controllerRef?.current ?? null;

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
    const ctrl = currentController();
    internalAligning = true;
    try {
      if (restore) {
        if (!alignToPreviewScrollAnchor(list, column, restore, ctrl)) {
          list.scrollTop = restore.top;
        }
      } else if (pendingPrepend !== undefined) {
        if (ctrl?.virtualized) {
          const currentRowCount = ctrl.rowIndex.rows.length;
          const nextAnchorIdx =
            pendingPrepend.anchor.anchorKey !== undefined
              ? findReadOnlyAnchorRowIndex(ctrl.rowIndex, pendingPrepend.anchor.anchorKey)
              : -1;
          const rowsCommitted =
            !pendingPrepend.virtualizedAtCapture ||
            currentRowCount !== pendingPrepend.previousRowCount ||
            (nextAnchorIdx >= 0 && nextAnchorIdx !== pendingPrepend.previousAnchorIndex);
          if (!rowsCommitted) {
            previousTop = list.scrollTop;
            return;
          }
          const aligned = alignToPreviewScrollAnchor(list, column, pendingPrepend.anchor, ctrl);
          if (!aligned) {
            list.scrollTop = Math.max(0, list.scrollHeight - pendingPrepend.distanceFromBottom);
          }
          pendingPrepend = undefined;
          setFollowing(list.scrollHeight - list.clientHeight - list.scrollTop <= 4);
        } else {
          list.scrollTop = list.scrollHeight - pendingPrepend.distanceFromBottom;
          pendingPrepend = undefined;
          setFollowing(list.scrollHeight - list.clientHeight - list.scrollTop <= 4);
        }
      } else if (following) {
        if (ctrl?.virtualized) {
          ctrl.scrollToBottom();
        } else {
          list.scrollTop = list.scrollHeight;
        }
      }
      previousTop = list.scrollTop;
    } finally {
      internalAligning = false;
    }
  };

  const onScroll = () => {
    const top = Math.max(0, list.scrollTop);
    if (top === previousTop) return;
    if (restore || programmaticScroll) {
      previousTop = top;
      return;
    }
    const floor = Math.max(0, list.scrollHeight - list.clientHeight);
    if (top < previousTop - 0.5) {
      setFollowing(false);
    } else {
      setFollowing(floor - top <= 4);
    }
    if (!following && top < previousTop && top <= 16 && autoLoad) void runLoadEarlier();
    previousTop = top;
  };

  const cancelRestore = () => {
    restore = undefined;
    cancelAnimationFrame(frame);
    wakeIdleWaiters();
  };

  const onUserInput = (event?: Event) => {
    programmaticScroll = false;
    cancelRestore();
    pendingPrepend = undefined;
    currentController()?.cancelPendingAlign();
    if (event && "deltaY" in event && typeof (event as WheelEvent).deltaY === "number") {
      if ((event as WheelEvent).deltaY < 0) {
        setFollowing(false);
      }
    }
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
      setFollowing(list.scrollHeight - list.clientHeight - list.scrollTop <= 4);
      previousTop = list.scrollTop;
      restore = undefined;
    });
  };

  const unsubscribe = source.subscribe(() => {
    const previous = current;
    current = source.getSnapshot();
    const ctrl = currentController();
    if (current.change.kind === "prepend" && !restore) {
      const anchor = capturePreviewScrollAnchor(list, column, turnCount(previous), ctrl);
      const previousAnchorIndex =
        ctrl && anchor.anchorKey !== undefined
          ? findReadOnlyAnchorRowIndex(ctrl.rowIndex, anchor.anchorKey)
          : -1;
      pendingPrepend = {
        anchor,
        distanceFromBottom: list.scrollHeight - list.scrollTop,
        previousRowCount: ctrl?.rowIndex.rows.length ?? 0,
        previousAnchorIndex,
        virtualizedAtCapture: ctrl?.virtualized === true,
      };
      setFollowing(false);
    } else if (
      current.change.kind === "replace" &&
      !following &&
      current.hasMore &&
      (restore ? !reachedAnchor(current, restore) : turnCount(current) < turnCount(previous))
    ) {
      const preserved =
        restore ?? capturePreviewScrollAnchor(list, column, turnCount(previous), ctrl);
      cancelRestore();
      pendingPrepend = undefined;
      const anchor: PreviewScrollAnchor = { ...preserved };
      restore = anchor;
      frame = requestAnimationFrame(() => void restoreDepth(anchor));
    }
  });

  const handleResize = () => {
    const nextWidth = Math.round(column.getBoundingClientRect().width);
    if (nextWidth > 0 && lastObservedWidth > 0 && Math.abs(nextWidth - lastObservedWidth) >= 1) {
      lastObservedWidth = nextWidth;
      currentController()?.remeasure();
    } else if (nextWidth > 0) {
      lastObservedWidth = nextWidth;
    }
    align();
  };

  align();
  list.addEventListener("scroll", onScroll, { passive: true });
  list.addEventListener("wheel", onUserInput, { passive: true });
  list.addEventListener("touchstart", onUserInput, { passive: true });
  list.addEventListener("pointerdown", onUserInput, { passive: true });
  list.addEventListener("keydown", onUserInput, { passive: true });
  const observer =
    typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(handleResize);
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
    pauseFollowing() {
      if (internalAligning) return;
      cancelRestore();
      pendingPrepend = undefined;
      programmaticScroll = true;
      setFollowing(false);
      previousTop = Math.max(0, list.scrollTop);
    },
    endProgrammaticScroll() {
      programmaticScroll = false;
      previousTop = Math.max(0, list.scrollTop);
    },
    notifyLayout() {
      align();
    },
    dispose() {
      programmaticScroll = false;
      cancelRestore();
      pendingPrepend = undefined;
      currentController()?.cancelPendingAlign();
      observer?.disconnect();
      list.removeEventListener("scroll", onScroll);
      list.removeEventListener("wheel", onUserInput);
      list.removeEventListener("touchstart", onUserInput);
      list.removeEventListener("pointerdown", onUserInput);
      list.removeEventListener("keydown", onUserInput);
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
  controllerRef?: RefObject<PreviewScrollController | null>,
  followingRef?: { current: boolean },
): {
  readonly notifyLayout: () => void;
  readonly pauseFollowing: () => void;
  readonly endProgrammaticScroll: () => void;
} {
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
      controllerRef,
      followingRef,
    });
    attachmentRef.current = attachment;
    return () => {
      if (attachmentRef.current === attachment) attachmentRef.current = null;
      attachment.dispose();
    };
  }, [listRef, columnRef, source, loadEarlier, controllerRef, followingRef]);

  const notifyLayout = useCallback(() => {
    attachmentRef.current?.notifyLayout();
  }, []);

  const pauseFollowing = useCallback(() => {
    attachmentRef.current?.pauseFollowing();
  }, []);

  const endProgrammaticScroll = useCallback(() => {
    attachmentRef.current?.endProgrammaticScroll();
  }, []);

  return { notifyLayout, pauseFollowing, endProgrammaticScroll };
}
