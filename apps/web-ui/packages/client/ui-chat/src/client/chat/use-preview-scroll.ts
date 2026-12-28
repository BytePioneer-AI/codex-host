import { useCallback, useLayoutEffect, useRef, type RefObject } from "react";
import type {
  SessionEventSource,
  SessionEventWindow,
} from "@deepseek-ai/dsh-api-session-controller/client";
import {
  findReadOnlyAnchorRowIndex,
  type ReadOnlyScrollController,
} from "./use-read-only-virtualizer.ts";
import { ProgrammaticScrollMarks, type ScrollCause } from "./follow-policy.ts";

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
  /** Record a programmatic scroll write (e.g. from the virtualizer) so async scroll echoes never revoke follow. */
  recordProgrammaticScroll(target: number, cause?: Exclude<ScrollCause, "reader">): void;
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
  let previousFloor = Math.max(0, list.scrollHeight - list.clientHeight);
  let pendingReaderUpward = 0;
  const marks = new ProgrammaticScrollMarks();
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

  const writeScrollTop = (target: number, cause: Exclude<ScrollCause, "reader">): void => {
    const safeTarget = Math.max(0, target);
    marks.record(safeTarget, cause, 0);
    list.scrollTop = safeTarget;
    const landedTop = Math.max(0, list.scrollTop);
    if (Math.abs(landedTop - safeTarget) > 0.5) {
      marks.record(landedTop, cause, 0);
    }
    previousTop = landedTop;
    previousFloor = Math.max(0, list.scrollHeight - list.clientHeight);
    pendingReaderUpward = 0;
  };

  const align = () => {
    const ctrl = currentController();
    internalAligning = true;
    try {
      if (restore) {
        const beforeTop = Math.max(0, list.scrollTop);
        if (!alignToPreviewScrollAnchor(list, column, restore, ctrl)) {
          writeScrollTop(restore.top, "restore");
        } else if (Math.abs(Math.max(0, list.scrollTop) - beforeTop) > 0.5) {
          marks.record(list.scrollTop, "restore", 0);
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
            pendingReaderUpward = 0;
            previousTop = Math.max(0, list.scrollTop);
            previousFloor = Math.max(0, list.scrollHeight - list.clientHeight);
            return;
          }
          const beforeTop = Math.max(0, list.scrollTop);
          const aligned = alignToPreviewScrollAnchor(list, column, pendingPrepend.anchor, ctrl);
          if (!aligned) {
            writeScrollTop(
              Math.max(0, list.scrollHeight - pendingPrepend.distanceFromBottom),
              "prepend",
            );
          } else if (Math.abs(Math.max(0, list.scrollTop) - beforeTop) > 0.5) {
            marks.record(list.scrollTop, "prepend", 0);
          }
          pendingPrepend = undefined;
          setFollowing(list.scrollHeight - list.clientHeight - list.scrollTop <= 4);
        } else {
          writeScrollTop(
            Math.max(0, list.scrollHeight - pendingPrepend.distanceFromBottom),
            "prepend",
          );
          pendingPrepend = undefined;
          setFollowing(list.scrollHeight - list.clientHeight - list.scrollTop <= 4);
        }
      } else if (following) {
        if (ctrl?.virtualized) {
          const beforeTop = Math.max(0, list.scrollTop);
          ctrl.scrollToBottom();
          const afterTop = Math.max(0, list.scrollTop);
          if (Math.abs(afterTop - beforeTop) > 0.5) {
            marks.record(afterTop, "follow", 0);
          }
        } else {
          writeScrollTop(Math.max(0, list.scrollHeight - list.clientHeight), "follow");
        }
      }
      pendingReaderUpward = 0;
      previousTop = Math.max(0, list.scrollTop);
      previousFloor = Math.max(0, list.scrollHeight - list.clientHeight);
    } finally {
      internalAligning = false;
    }
  };

  const onScroll = () => {
    const top = Math.max(0, list.scrollTop);
    const floor = Math.max(0, list.scrollHeight - list.clientHeight);
    const prevTop = previousTop;
    const prevFloor = previousFloor;

    // Consume a completed write before the equal-position fast path. The browser can
    // echo a write after align() has already refreshed previousTop, and leaving that
    // mark alive can swallow a later reader scroll near the same position.
    if (marks.consume(top, floor) !== null) {
      pendingReaderUpward = 0;
      previousTop = top;
      previousFloor = floor;
      return;
    }
    if (top === prevTop) {
      previousFloor = floor;
      return;
    }
    if (restore || programmaticScroll) {
      pendingReaderUpward = 0;
      previousTop = top;
      previousFloor = floor;
      return;
    }
    if (top < prevTop) {
      // A shrinking scrollHeight clamps scrollTop downward while staying at the floor;
      // never mistake that passive clamp for an upward reader scroll.
      const passiveShrinkClamp = floor < prevFloor - 0.5 && Math.abs(floor - top) <= 0.5;
      if (passiveShrinkClamp) {
        pendingReaderUpward = 0;
      } else {
        pendingReaderUpward += prevTop - top;
        if (pendingReaderUpward > 0.5) {
          marks.clearFollowMarks();
          setFollowing(false);
          pendingReaderUpward = 0;
        }
      }
    } else {
      pendingReaderUpward = 0;
      if (!following && floor - top <= 4) {
        setFollowing(true);
      }
    }
    if (!following && top < prevTop && top <= 16 && autoLoad) void runLoadEarlier();
    previousTop = top;
    previousFloor = floor;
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
    marks.clear();
    pendingReaderUpward = 0;
    previousTop = Math.max(0, list.scrollTop);
    previousFloor = Math.max(0, list.scrollHeight - list.clientHeight);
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
      marks.clearFollowMarks();
      pendingReaderUpward = 0;
      setFollowing(false);
      previousTop = Math.max(0, list.scrollTop);
      previousFloor = Math.max(0, list.scrollHeight - list.clientHeight);
    },
    endProgrammaticScroll() {
      programmaticScroll = false;
      pendingReaderUpward = 0;
      previousTop = Math.max(0, list.scrollTop);
      previousFloor = Math.max(0, list.scrollHeight - list.clientHeight);
    },
    recordProgrammaticScroll(target: number, cause: Exclude<ScrollCause, "reader"> = "reflow") {
      marks.record(target, cause, 0);
    },
    notifyLayout() {
      align();
    },
    dispose() {
      programmaticScroll = false;
      marks.clear();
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
  readonly recordProgrammaticScroll: (
    target: number,
    cause?: Exclude<ScrollCause, "reader">,
  ) => void;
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

  const recordProgrammaticScroll = useCallback(
    (target: number, cause?: Exclude<ScrollCause, "reader">) => {
      attachmentRef.current?.recordProgrammaticScroll(target, cause);
    },
    [],
  );

  return { notifyLayout, pauseFollowing, endProgrammaticScroll, recordProgrammaticScroll };
}
