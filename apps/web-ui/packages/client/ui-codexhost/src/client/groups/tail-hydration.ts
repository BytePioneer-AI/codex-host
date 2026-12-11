/**
 * One-shot viewport-first hydration for opening long Group Chat timelines.
 *
 * Mounts a small slice around the reader's landing position on Frame 1 (either
 * the trailing floor or a saved mid-history anchor message) so the visible
 * viewport paints immediately, then expands the remaining already-loaded
 * messages over subsequent rAF frames without unmounting mounted rows or
 * estimating row heights. Any upward intent near the top boundary, Cmd/Ctrl+F,
 * or explicit history load flushes synchronously.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { GroupMessage } from "@codexhost/shared-contracts";

/** Trailing messages mounted on Frame 1 when opening a room at the tail. */
export const GROUP_TAIL_HYDRATION_INITIAL_COUNT = 12;
/** Messages mounted before a saved mid-history anchor on Frame 1. */
export const GROUP_ANCHOR_HYDRATION_BEFORE = 6;
/** Messages mounted at/after a saved mid-history anchor on Frame 1. */
export const GROUP_ANCHOR_HYDRATION_AFTER = 10;
/** Messages hydrated per rAF frame until the loaded window is fully mounted. */
export const GROUP_TAIL_HYDRATION_BATCH_SIZE = 12;

export interface GroupHydrationWindow {
  readonly startIndex: number;
  /** Exclusive upper bound, or `null` when hydrated all the way through the live tail. */
  readonly endIndex: number | null;
}

/**
 * Compute the starting slice index into `messages` for Frame 1 when opening at
 * the tail, or `0` when all loaded messages should mount immediately.
 */
export function computeGroupTailStartIndex(
  messagesLength: number,
  options: { readonly hasSavedNonTailScroll: boolean },
): number {
  if (options.hasSavedNonTailScroll || messagesLength <= GROUP_TAIL_HYDRATION_INITIAL_COUNT) {
    return 0;
  }
  return messagesLength - GROUP_TAIL_HYDRATION_INITIAL_COUNT;
}

/**
 * Compute the Frame-1 slice window `[startIndex, endIndex)` for either a tail
 * landing or a saved mid-history anchor seq.
 */
export function computeGroupInitialWindow(
  messages: readonly GroupMessage[],
  options: {
    readonly hasSavedNonTailScroll: boolean;
    readonly savedAnchorSeq?: number | undefined;
  },
): GroupHydrationWindow {
  const len = messages.length;
  if (!options.hasSavedNonTailScroll) {
    return {
      startIndex: computeGroupTailStartIndex(len, { hasSavedNonTailScroll: false }),
      endIndex: null,
    };
  }
  const initialAnchorSpan = GROUP_ANCHOR_HYDRATION_BEFORE + GROUP_ANCHOR_HYDRATION_AFTER;
  if (options.savedAnchorSeq === undefined || len <= initialAnchorSpan) {
    return { startIndex: 0, endIndex: null };
  }
  const anchorIndex = messages.findIndex((msg) => msg.seq === options.savedAnchorSeq);
  if (anchorIndex < 0) {
    return { startIndex: 0, endIndex: null };
  }
  const startIndex = Math.max(0, anchorIndex - GROUP_ANCHOR_HYDRATION_BEFORE);
  const rawEnd = anchorIndex + GROUP_ANCHOR_HYDRATION_AFTER;
  const endIndex = rawEnd >= len ? null : rawEnd;
  return { startIndex, endIndex };
}

export interface GroupTailHydrationInput {
  readonly roomId: string;
  readonly messages: readonly GroupMessage[];
  readonly hasSavedNonTailScroll: boolean;
  readonly savedAnchorSeq?: number | undefined;
  readonly onBeforePrepend?: (() => void) | undefined;
}

export interface GroupTailHydrationResult {
  readonly visibleMessages: readonly GroupMessage[];
  readonly tailStartIndex: number;
  readonly tailEndIndex: number | null;
  readonly tailHydrating: boolean;
  readonly flushTailHydration: () => void;
}

interface RoomWindowState {
  readonly roomId: string;
  readonly initialized: boolean;
  readonly startIndex: number;
  readonly endIndex: number | null;
  readonly anchorFirstSeq: number;
  readonly anchorEndSeq: number | null;
  readonly listFirstSeq: number;
  readonly listLastSeq: number;
}

function createWindowState(
  roomId: string,
  initialized: boolean,
  messages: readonly GroupMessage[],
  startIndex: number,
  endIndex: number | null,
): RoomWindowState {
  if (messages.length === 0) {
    return {
      roomId,
      initialized: false,
      startIndex: 0,
      endIndex: null,
      anchorFirstSeq: 0,
      anchorEndSeq: null,
      listFirstSeq: 0,
      listLastSeq: 0,
    };
  }
  const safeStart = startIndex <= 0 ? 0 : Math.min(startIndex, messages.length - 1);
  const safeEnd =
    endIndex === null || endIndex >= messages.length ? null : Math.max(safeStart + 1, endIndex);
  return {
    roomId,
    initialized,
    startIndex: safeStart,
    endIndex: safeEnd,
    anchorFirstSeq: messages[safeStart]?.seq ?? 0,
    anchorEndSeq: safeEnd !== null ? (messages[safeEnd]?.seq ?? null) : null,
    listFirstSeq: messages[0]!.seq,
    listLastSeq: messages[messages.length - 1]!.seq,
  };
}

export function useGroupTailHydration({
  roomId,
  messages,
  hasSavedNonTailScroll,
  savedAnchorSeq,
  onBeforePrepend,
}: GroupTailHydrationInput): GroupTailHydrationResult {
  const canUseRaf = typeof requestAnimationFrame === "function";
  const onBeforePrependRef = useRef(onBeforePrepend);
  onBeforePrependRef.current = onBeforePrepend;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const computeInitial = (): RoomWindowState => {
    if (messages.length === 0) {
      return createWindowState(roomId, false, messages, 0, null);
    }
    if (!canUseRaf) {
      return createWindowState(roomId, true, messages, 0, null);
    }
    const win = computeGroupInitialWindow(messages, {
      hasSavedNonTailScroll,
      savedAnchorSeq,
    });
    return createWindowState(roomId, true, messages, win.startIndex, win.endIndex);
  };

  const [state, setState] = useState<RoomWindowState>(() => computeInitial());

  let current = state;
  if (state.roomId !== roomId) {
    current = computeInitial();
    setState(current);
  } else if (messages.length === 0) {
    if (state.initialized || state.startIndex !== 0 || state.endIndex !== null) {
      current = createWindowState(roomId, false, messages, 0, null);
      setState(current);
    }
  } else if (!state.initialized) {
    current = computeInitial();
    setState(current);
  } else if (state.startIndex > 0 || state.endIndex !== null) {
    const newFirstSeq = messages[0]!.seq;
    const newLastSeq = messages[messages.length - 1]!.seq;
    const needsRebase =
      newFirstSeq !== state.listFirstSeq ||
      newLastSeq < state.listLastSeq ||
      state.startIndex >= messages.length;
    if (needsRebase) {
      const overlapsPrevious = newFirstSeq <= state.listLastSeq && newLastSeq >= state.listFirstSeq;
      const shiftedStart = overlapsPrevious
        ? messages.findIndex((msg) => msg.seq >= state.anchorFirstSeq)
        : -1;
      if (shiftedStart < 0) {
        // Disjoint window replacement (or anchor no longer exists): recompute from the new list.
        current = computeInitial();
      } else {
        let shiftedEnd: number | null = null;
        if (state.endIndex !== null && state.anchorEndSeq !== null) {
          const idx = messages.findIndex((msg) => msg.seq >= state.anchorEndSeq!);
          shiftedEnd = idx < 0 || idx >= messages.length ? null : Math.max(shiftedStart + 1, idx);
        }
        current = createWindowState(roomId, true, messages, shiftedStart, shiftedEnd);
      }
      setState(current);
    }
  }

  const effectiveStartIndex =
    current.startIndex <= 0 ? 0 : Math.min(current.startIndex, Math.max(0, messages.length - 1));
  const effectiveEndIndex =
    current.endIndex === null || current.endIndex >= messages.length ? null : current.endIndex;
  const tailHydrating = effectiveStartIndex > 0 || effectiveEndIndex !== null;

  const rafRef = useRef<number | null>(null);
  const hydratingRef = useRef(tailHydrating);
  hydratingRef.current = tailHydrating;
  const startIndexRef = useRef(effectiveStartIndex);
  startIndexRef.current = effectiveStartIndex;

  const cancelScheduledFrame = useCallback(() => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const flushTailHydration = useCallback(() => {
    cancelScheduledFrame();
    if (!hydratingRef.current) return;
    if (startIndexRef.current > 0) {
      onBeforePrependRef.current?.();
    }
    hydratingRef.current = false;
    flushSync(() => {
      setState((prev) =>
        prev.startIndex === 0 && prev.endIndex === null
          ? prev
          : createWindowState(prev.roomId, prev.initialized, messagesRef.current, 0, null),
      );
    });
  }, [cancelScheduledFrame]);

  useEffect(() => {
    if (!tailHydrating || typeof requestAnimationFrame !== "function") return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      if (startIndexRef.current > 0) {
        onBeforePrependRef.current?.();
      }
      setState((prev) => {
        const latestMessages = messagesRef.current;
        const totalLen = latestMessages.length;
        if (totalLen === 0) {
          return createWindowState(prev.roomId, false, latestMessages, 0, null);
        }
        if (prev.startIndex > 0) {
          const nextStart = Math.max(
            0,
            Math.min(prev.startIndex, totalLen - 1) - GROUP_TAIL_HYDRATION_BATCH_SIZE,
          );
          return createWindowState(
            prev.roomId,
            prev.initialized,
            latestMessages,
            nextStart,
            prev.endIndex,
          );
        }
        if (prev.endIndex !== null) {
          const nextEnd = prev.endIndex + GROUP_TAIL_HYDRATION_BATCH_SIZE;
          return createWindowState(
            prev.roomId,
            prev.initialized,
            latestMessages,
            0,
            nextEnd >= totalLen ? null : nextEnd,
          );
        }
        return prev;
      });
    });
    return cancelScheduledFrame;
  }, [
    tailHydrating,
    effectiveStartIndex,
    effectiveEndIndex,
    messages.length,
    cancelScheduledFrame,
  ]);

  useEffect(() => {
    if (!tailHydrating || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
        flushTailHydration();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [tailHydrating, flushTailHydration]);

  const visibleMessages = useMemo(() => {
    if (effectiveStartIndex === 0 && effectiveEndIndex === null) return messages;
    return effectiveEndIndex === null
      ? messages.slice(effectiveStartIndex)
      : messages.slice(effectiveStartIndex, effectiveEndIndex);
  }, [messages, effectiveStartIndex, effectiveEndIndex]);

  return {
    visibleMessages,
    tailStartIndex: effectiveStartIndex,
    tailEndIndex: effectiveEndIndex,
    tailHydrating,
    flushTailHydration,
  };
}
