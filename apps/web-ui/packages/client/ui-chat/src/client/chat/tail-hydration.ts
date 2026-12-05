/**
 * One-shot tail-first hydration for opening long transcripts at the floor.
 *
 * Mounts the tail slice on Frame 1 so the visible viewport paints immediately,
 * then prepends the remaining already-loaded entries over 1–3 rAF ticks without
 * ever unmounting a row or estimating row heights. Any upward reader intent,
 * TurnNavigator jump, viewRequest focus, or Cmd/Ctrl+F flushes synchronously.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type { RenderEntry } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import type { ChatNodeStore } from "../contract/snapshot.ts";
import { runWithSynchronousSearchableFlush } from "./searchable-hidden.ts";

/** Minimum loaded entries before tail-first hydration activates. */
export const TAIL_HYDRATION_MIN_ENTRIES = 16;
/** Minimum trailing turns included on Frame 1 when within the initial entry cap. */
export const TAIL_HYDRATION_MIN_TURNS = 2;
/** Upper bound on Frame-1 entries when a single trailing turn is very large. */
export const TAIL_HYDRATION_MAX_INITIAL_ENTRIES = 24;
/** Minimum entries prepended per rAF tick so hydration finishes in 1–3 frames. */
const TAIL_HYDRATION_MIN_BATCH_SIZE = 16;
const TAIL_HYDRATION_MAX_FRAMES = 3;

function entryTurn(entry: RenderEntry, nodeStore: ChatNodeStore): number | undefined {
  if (entry.kind !== "node") return undefined;
  const location = nodeStore.get(entry.key)?.location;
  return location?.kind === "turn" || location?.kind === "step" ? location.turn.turn : undefined;
}

/**
 * Compute the starting slice index into `entries` for Frame 1, or `0` when all
 * entries should mount immediately.
 */
export function computeInitialTailStartIndex(
  entries: readonly RenderEntry[],
  nodeStore: ChatNodeStore,
  options: {
    readonly hasSavedScroll: boolean;
    readonly hasChatViewRequest: boolean;
  },
): number {
  if (
    options.hasSavedScroll ||
    options.hasChatViewRequest ||
    entries.length <= TAIL_HYDRATION_MIN_ENTRIES
  ) {
    return 0;
  }
  const seenTurns = new Set<number>();
  let count = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    const turn = entryTurn(entry, nodeStore);
    if (count >= TAIL_HYDRATION_MIN_ENTRIES) {
      if (count >= TAIL_HYDRATION_MAX_INITIAL_ENTRIES) {
        return index + 1;
      }
      if (
        seenTurns.size >= TAIL_HYDRATION_MIN_TURNS &&
        turn !== undefined &&
        !seenTurns.has(turn)
      ) {
        return index + 1;
      }
      if (seenTurns.size > TAIL_HYDRATION_MIN_TURNS) {
        return index + 1;
      }
    }
    if (turn !== undefined) seenTurns.add(turn);
    count += 1;
  }
  return 0;
}

export interface TailFirstHydrationInput {
  readonly sessionId: string;
  readonly entries: readonly RenderEntry[];
  readonly nodeStore: ChatNodeStore;
  readonly chatScroll: ChatViewSlotProps["chatScroll"];
  readonly viewRequest: ChatViewSlotProps["viewRequest"];
}

export interface TailFirstHydrationResult {
  readonly visibleEntries: readonly RenderEntry[];
  readonly tailStartIndex: number;
  readonly tailHydrating: boolean;
  readonly flushTailHydration: () => void;
}

interface SessionTailState {
  sessionId: string;
  initialized: boolean;
  startIndex: number;
  batchSize: number;
}

export function useTailFirstHydration({
  sessionId,
  entries,
  nodeStore,
  chatScroll,
  viewRequest,
}: TailFirstHydrationInput): TailFirstHydrationResult {
  const hasChatViewRequest = viewRequest?.view === "chat";
  const canUseRaf = typeof requestAnimationFrame === "function";

  const computeForEntries = (): { initialized: boolean; startIndex: number; batchSize: number } => {
    if (entries.length === 0) {
      return { initialized: false, startIndex: 0, batchSize: 0 };
    }
    if (!canUseRaf) {
      return { initialized: true, startIndex: 0, batchSize: 0 };
    }
    const startIndex = computeInitialTailStartIndex(entries, nodeStore, {
      hasSavedScroll: chatScroll.read() !== null,
      hasChatViewRequest,
    });
    const batchSize =
      startIndex > 0
        ? Math.max(TAIL_HYDRATION_MIN_BATCH_SIZE, Math.ceil(startIndex / TAIL_HYDRATION_MAX_FRAMES))
        : 0;
    return { initialized: true, startIndex, batchSize };
  };

  const [state, setState] = useState<SessionTailState>(() => ({
    sessionId,
    ...computeForEntries(),
  }));

  let current = state;
  if (state.sessionId !== sessionId) {
    current = { sessionId, ...computeForEntries() };
    setState(current);
  } else if (!state.initialized && entries.length > 0) {
    current = { sessionId, ...computeForEntries() };
    setState(current);
  } else if (hasChatViewRequest && state.startIndex > 0) {
    current = { ...state, startIndex: 0, batchSize: 0 };
    setState(current);
  }

  const effectiveStartIndex =
    hasChatViewRequest || current.startIndex <= 0
      ? 0
      : Math.min(current.startIndex, Math.max(0, entries.length - 1));
  const tailHydrating = effectiveStartIndex > 0;

  const rafRef = useRef<number | null>(null);
  const hydratingRef = useRef(tailHydrating);
  hydratingRef.current = tailHydrating;

  const cancelScheduledFrame = useCallback(() => {
    if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
  }, []);

  const flushTailHydration = useCallback(() => {
    cancelScheduledFrame();
    if (!hydratingRef.current) return;
    hydratingRef.current = false;
    flushSync(() => {
      setState((prev) => (prev.startIndex === 0 ? prev : { ...prev, startIndex: 0, batchSize: 0 }));
    });
  }, [cancelScheduledFrame]);

  useEffect(() => {
    if (!tailHydrating || typeof requestAnimationFrame !== "function") return;
    const stepSize = Math.max(TAIL_HYDRATION_MIN_BATCH_SIZE, current.batchSize);
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      setState((prev) => {
        if (prev.startIndex <= 0) return prev;
        const nextStart = Math.max(0, prev.startIndex - stepSize);
        return { ...prev, startIndex: nextStart };
      });
    });
    return cancelScheduledFrame;
  }, [tailHydrating, effectiveStartIndex, current.batchSize, cancelScheduledFrame]);

  useEffect(() => {
    if (!tailHydrating || typeof window === "undefined") return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
        runWithSynchronousSearchableFlush(
          typeof document !== "undefined" ? document : null,
          flushTailHydration,
        );
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [tailHydrating, flushTailHydration]);

  const visibleEntries = effectiveStartIndex > 0 ? entries.slice(effectiveStartIndex) : entries;

  return {
    visibleEntries,
    tailStartIndex: effectiveStartIndex,
    tailHydrating,
    flushTailHydration,
  };
}
