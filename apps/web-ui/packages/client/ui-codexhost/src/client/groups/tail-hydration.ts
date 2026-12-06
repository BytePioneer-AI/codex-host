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

  const computeInitial = (): {
    readonly initialized: boolean;
    readonly startIndex: number;
    readonly endIndex: number | null;
  } => {
    if (messages.length === 0) {
      return { initialized: false, startIndex: 0, endIndex: null };
    }
    if (!canUseRaf) {
      return { initialized: true, startIndex: 0, endIndex: null };
    }
    const win = computeGroupInitialWindow(messages, {
      hasSavedNonTailScroll,
      savedAnchorSeq,
    });
    return { initialized: true, startIndex: win.startIndex, endIndex: win.endIndex };
  };

  const [state, setState] = useState<RoomWindowState>(() => ({
    roomId,
    ...computeInitial(),
  }));

  let current = state;
  if (state.roomId !== roomId) {
    current = { roomId, ...computeInitial() };
    setState(current);
  } else if (!state.initialized && messages.length > 0) {
    current = { roomId, ...computeInitial() };
    setState(current);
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
          : { ...prev, startIndex: 0, endIndex: null },
      );
    });
  }, [cancelScheduledFrame]);

  useEffect(() => {
    if (!tailHydrating || typeof requestAnimationFrame !== "function") return;
    const totalLen = messages.length;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      if (startIndexRef.current > 0) {
        onBeforePrependRef.current?.();
      }
      setState((prev) => {
        if (prev.startIndex > 0) {
          return {
            ...prev,
            startIndex: Math.max(0, prev.startIndex - GROUP_TAIL_HYDRATION_BATCH_SIZE),
          };
        }
        if (prev.endIndex !== null) {
          const nextEnd = prev.endIndex + GROUP_TAIL_HYDRATION_BATCH_SIZE;
          return {
            ...prev,
            endIndex: nextEnd >= totalLen ? null : nextEnd,
          };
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
