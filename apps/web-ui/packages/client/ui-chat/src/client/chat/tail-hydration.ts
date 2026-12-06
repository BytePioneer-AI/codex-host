/**
 * One-shot viewport-first hydration for opening long transcripts.
 *
 * Mounts a bounded slice around the reader's landing position on Frame 1 (either
 * the trailing turns at the floor or a saved mid-history anchor) so the visible
 * viewport paints immediately, then expands the remaining already-loaded entries
 * in fixed-size rAF batches without unmounting rows or estimating heights. Any
 * reader boundary intent, TurnNavigator jump, viewRequest focus, or Cmd/Ctrl+F
 * flushes synchronously.
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from "react";
import { flushSync } from "react-dom";
import type { NodeReference, RenderEntry } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatScrollPosition, ChatViewSlotProps } from "../contract/slots.ts";
import type { ChatNodeStore } from "../contract/snapshot.ts";
import { runWithSynchronousSearchableFlush } from "./searchable-hidden.ts";

/** Minimum loaded entries before tail-first hydration activates. */
export const TAIL_HYDRATION_MIN_ENTRIES = 16;
/** Minimum trailing turns included on Frame 1 when within the initial entry cap. */
export const TAIL_HYDRATION_MIN_TURNS = 2;
/** Upper bound on Frame-1 entries when a single trailing turn is very large. */
export const TAIL_HYDRATION_MAX_INITIAL_ENTRIES = 24;
/** Entries mounted before a saved mid-history anchor on Frame 1. */
export const TAIL_HYDRATION_ANCHOR_BEFORE = 8;
/** Entries mounted at/after a saved mid-history anchor on Frame 1. */
export const TAIL_HYDRATION_ANCHOR_AFTER = 12;
/** Fixed entries hydrated per rAF frame so long sessions never spike Frame 2–4. */
export const TAIL_HYDRATION_BATCH_SIZE = 16;

export interface HydrationWindow {
  readonly startIndex: number;
  /** Exclusive upper bound, or `null` when hydrated all the way through the live tail. */
  readonly endIndex: number | null;
}

export type HydrationPriority = "end" | "all" | null;

function entryTurn(entry: RenderEntry, nodeStore: ChatNodeStore): number | undefined {
  if (entry.kind !== "node") return undefined;
  const location = nodeStore.get(entry.key)?.location;
  return location?.kind === "turn" || location?.kind === "step" ? location.turn.turn : undefined;
}

function entryIdentity(entry: RenderEntry): string {
  return entry.kind === "group"
    ? `group:${entry.key}`
    : `node:${entry.key}:${entry.groupPart ?? ""}`;
}

function nodeAnchorKey(key: string, groupPart?: string): string {
  return groupPart === undefined || groupPart === "response"
    ? key
    : JSON.stringify([key, groupPart]);
}

function matchesExactNodeAnchor(entry: NodeReference, anchorKey: string): boolean {
  return nodeAnchorKey(entry.key, entry.groupPart) === anchorKey;
}

/**
 * Locate the directly visible top-level entry index that owns a saved scroll
 * `anchorKey` (top-level node rows and group headers). Anchors belonging to
 * collapsed-by-default group members intentionally return `-1` so restoration
 * mounts the full transcript before falling back to full-layout `scrollTop`.
 */
export function findSavedAnchorIndex(entries: readonly RenderEntry[], anchorKey: string): number {
  let bareKeyFallback = -1;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.kind === "node") {
      if (matchesExactNodeAnchor(entry, anchorKey)) return index;
      if (bareKeyFallback < 0 && entry.key === anchorKey) bareKeyFallback = index;
      continue;
    }
    if (`group:${entry.key}` === anchorKey || entry.key === anchorKey) return index;
  }
  return bareKeyFallback;
}

/**
 * Compute the starting slice index into `entries` for Frame 1 when opening at
 * the floor, or `0` when all entries should mount immediately.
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

/**
 * Compute the Frame-1 slice window `[startIndex, endIndex)` for either a tail
 * landing or a saved mid-history scroll anchor.
 */
export function computeInitialHydrationWindow(
  entries: readonly RenderEntry[],
  nodeStore: ChatNodeStore,
  options: {
    readonly savedScroll: ChatScrollPosition | null;
    readonly hasChatViewRequest: boolean;
  },
): HydrationWindow {
  if (options.hasChatViewRequest) {
    return { startIndex: 0, endIndex: null };
  }
  if (options.savedScroll === null) {
    return {
      startIndex: computeInitialTailStartIndex(entries, nodeStore, {
        hasSavedScroll: false,
        hasChatViewRequest: false,
      }),
      endIndex: null,
    };
  }
  const initialAnchorSpan = TAIL_HYDRATION_ANCHOR_BEFORE + TAIL_HYDRATION_ANCHOR_AFTER;
  if (entries.length <= initialAnchorSpan) {
    return { startIndex: 0, endIndex: null };
  }
  const anchorIndex = findSavedAnchorIndex(entries, options.savedScroll.anchorKey);
  if (anchorIndex < 0) {
    return { startIndex: 0, endIndex: null };
  }
  const startIndex = Math.max(0, anchorIndex - TAIL_HYDRATION_ANCHOR_BEFORE);
  const rawEnd = anchorIndex + TAIL_HYDRATION_ANCHOR_AFTER;
  const endIndex = rawEnd >= entries.length ? null : rawEnd;
  return { startIndex, endIndex };
}

export interface TailFirstHydrationInput {
  readonly sessionId: string;
  readonly entries: readonly RenderEntry[];
  readonly nodeStore: ChatNodeStore;
  readonly chatScroll: ChatViewSlotProps["chatScroll"];
  readonly viewRequest: ChatViewSlotProps["viewRequest"];
  readonly onBeforePrepend?: (() => void) | undefined;
  /** Hydration priority requested by scroll restore: `"end"` expands lower batches first, `"all"` releases the full window. */
  readonly hydrationPriorityRef?: MutableRefObject<HydrationPriority> | undefined;
  /** Release the lower tail bound immediately (e.g. when the user submits new input). */
  readonly releaseTailBound?: boolean | undefined;
  /** Latest committed transcript node key, used to release a bounded tail when a durable user node appends directly. */
  readonly lastKey?: string | null | undefined;
  /** Whether `lastKey` refers to a user node. */
  readonly lastIsUser?: boolean | undefined;
}

export interface TailFirstHydrationResult {
  readonly visibleEntries: readonly RenderEntry[];
  readonly tailStartIndex: number;
  readonly tailEndIndex: number | null;
  readonly tailHydrating: boolean;
  readonly flushTailHydration: () => void;
}

interface SessionWindowState {
  readonly sessionId: string;
  readonly initialized: boolean;
  readonly startIndex: number;
  readonly endIndex: number | null;
  readonly startEntryId: string | null;
  readonly savedAnchorKey: string | null;
  readonly lastKey: string | null;
}

function realignBoundedWindow(
  state: SessionWindowState,
  entries: readonly RenderEntry[],
): SessionWindowState {
  if (state.startIndex === 0 && state.endIndex === null) return state;
  if (state.startEntryId === null || entries.length === 0) return state;
  const currentAtStart = entries[state.startIndex];
  if (currentAtStart !== undefined && entryIdentity(currentAtStart) === state.startEntryId) {
    return state;
  }
  const shiftedStart = entries.findIndex((entry) => entryIdentity(entry) === state.startEntryId);
  if (shiftedStart < 0) {
    return {
      ...state,
      startIndex: 0,
      endIndex: null,
      startEntryId: null,
      savedAnchorKey: null,
    };
  }
  const delta = shiftedStart - state.startIndex;
  // When the upper bound was already open (`startIndex === 0`), keep newly prepended
  // history mounted at the top so `historyPrepended` preservation works normally,
  // while shifting `endIndex` forward by `delta` so the active reading rows stay mounted.
  const nextStart = state.startIndex === 0 && delta > 0 ? 0 : shiftedStart;
  const rawEnd = state.endIndex === null ? null : Math.max(nextStart, state.endIndex + delta);
  const nextEnd = rawEnd === null || rawEnd >= entries.length ? null : rawEnd;
  if (state.savedAnchorKey !== null) {
    const anchorIdx = findSavedAnchorIndex(entries, state.savedAnchorKey);
    const upperBound = nextEnd ?? entries.length;
    if (anchorIdx < 0 || anchorIdx < nextStart || anchorIdx >= upperBound) {
      return {
        ...state,
        startIndex: 0,
        endIndex: null,
        startEntryId: null,
        savedAnchorKey: null,
      };
    }
  }
  const stillBounded = nextStart > 0 || nextEnd !== null;
  const nextStartEntry = stillBounded ? entries[nextStart] : undefined;
  return {
    ...state,
    startIndex: nextStart,
    endIndex: nextEnd,
    startEntryId: nextStartEntry !== undefined ? entryIdentity(nextStartEntry) : null,
    savedAnchorKey: stillBounded ? state.savedAnchorKey : null,
  };
}

export function useTailFirstHydration({
  sessionId,
  entries,
  nodeStore,
  chatScroll,
  viewRequest,
  onBeforePrepend,
  hydrationPriorityRef,
  releaseTailBound = false,
  lastKey = null,
  lastIsUser = false,
}: TailFirstHydrationInput): TailFirstHydrationResult {
  const hasChatViewRequest = viewRequest?.view === "chat";
  const canUseRaf = typeof requestAnimationFrame === "function";

  const computeForEntries = (): Omit<SessionWindowState, "sessionId"> => {
    if (entries.length === 0) {
      return {
        initialized: false,
        startIndex: 0,
        endIndex: null,
        startEntryId: null,
        savedAnchorKey: null,
        lastKey,
      };
    }
    if (!canUseRaf) {
      return {
        initialized: true,
        startIndex: 0,
        endIndex: null,
        startEntryId: null,
        savedAnchorKey: null,
        lastKey,
      };
    }
    const savedScroll = chatScroll.read();
    const win = computeInitialHydrationWindow(entries, nodeStore, {
      savedScroll,
      hasChatViewRequest,
    });
    const endIndex = releaseTailBound ? null : win.endIndex;
    const bounded = win.startIndex > 0 || endIndex !== null;
    const startEntry = bounded ? entries[win.startIndex] : undefined;
    return {
      initialized: true,
      startIndex: win.startIndex,
      endIndex,
      startEntryId: startEntry !== undefined ? entryIdentity(startEntry) : null,
      savedAnchorKey: bounded ? (savedScroll?.anchorKey ?? null) : null,
      lastKey,
    };
  };

  const [state, setState] = useState<SessionWindowState>(() => ({
    sessionId,
    ...computeForEntries(),
  }));

  const directUserAppend =
    state.initialized &&
    state.endIndex !== null &&
    lastIsUser &&
    lastKey !== null &&
    lastKey !== state.lastKey;

  let current = state;
  if (state.sessionId !== sessionId) {
    current = { sessionId, ...computeForEntries() };
    setState(current);
  } else if (!state.initialized && entries.length > 0) {
    current = { sessionId, ...computeForEntries() };
    setState(current);
  } else if (hasChatViewRequest && (state.startIndex > 0 || state.endIndex !== null)) {
    current = {
      ...state,
      startIndex: 0,
      endIndex: null,
      startEntryId: null,
      savedAnchorKey: null,
      lastKey,
    };
    setState(current);
  } else if ((releaseTailBound || directUserAppend) && state.endIndex !== null) {
    const stillBounded = state.startIndex > 0;
    current = {
      ...state,
      endIndex: null,
      startEntryId: stillBounded ? state.startEntryId : null,
      savedAnchorKey: stillBounded ? state.savedAnchorKey : null,
      lastKey,
    };
    setState(current);
  } else if (state.initialized && (state.startIndex > 0 || state.endIndex !== null)) {
    const realigned = realignBoundedWindow(state, entries);
    if (realigned !== state) {
      current = realigned;
      setState(current);
    }
  }

  const effectiveStartIndex =
    hasChatViewRequest || current.startIndex <= 0
      ? 0
      : Math.min(current.startIndex, Math.max(0, entries.length - 1));
  const effectiveEndIndex =
    hasChatViewRequest ||
    releaseTailBound ||
    directUserAppend ||
    current.endIndex === null ||
    current.endIndex >= entries.length
      ? null
      : current.endIndex;
  const tailHydrating = effectiveStartIndex > 0 || effectiveEndIndex !== null;

  const rafRef = useRef<number | null>(null);
  const onBeforePrependRef = useRef(onBeforePrepend);
  const hydratingRef = useRef(tailHydrating);
  const startIndexRef = useRef(effectiveStartIndex);
  const endIndexRef = useRef(effectiveEndIndex);
  const entriesRef = useRef(entries);

  useLayoutEffect(() => {
    onBeforePrependRef.current = onBeforePrepend;
    hydratingRef.current = tailHydrating;
    startIndexRef.current = effectiveStartIndex;
    endIndexRef.current = effectiveEndIndex;
    entriesRef.current = entries;
  }, [onBeforePrepend, tailHydrating, effectiveStartIndex, effectiveEndIndex, entries]);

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
          : {
              ...prev,
              startIndex: 0,
              endIndex: null,
              startEntryId: null,
              savedAnchorKey: null,
            },
      );
    });
  }, [cancelScheduledFrame]);

  useEffect(() => {
    if (!tailHydrating || typeof requestAnimationFrame !== "function") return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      const priority = hydrationPriorityRef?.current ?? null;
      if (priority === "all") {
        setState((prev) =>
          prev.startIndex === 0 && prev.endIndex === null
            ? prev
            : {
                ...prev,
                startIndex: 0,
                endIndex: null,
                startEntryId: null,
                savedAnchorKey: null,
              },
        );
        return;
      }
      const preferEnd = priority === "end" && endIndexRef.current !== null;
      if (!preferEnd && startIndexRef.current > 0) {
        onBeforePrependRef.current?.();
      }
      const latestEntries = entriesRef.current;
      const totalLen = latestEntries.length;
      setState((prev) => {
        if (preferEnd && prev.endIndex !== null) {
          const nextEnd = prev.endIndex + TAIL_HYDRATION_BATCH_SIZE;
          const resolvedEnd = nextEnd >= totalLen ? null : nextEnd;
          const stillBounded = prev.startIndex > 0 || resolvedEnd !== null;
          return {
            ...prev,
            endIndex: resolvedEnd,
            startEntryId: stillBounded ? prev.startEntryId : null,
            savedAnchorKey: stillBounded ? prev.savedAnchorKey : null,
          };
        }
        if (prev.startIndex > 0) {
          const nextStart = Math.max(0, prev.startIndex - TAIL_HYDRATION_BATCH_SIZE);
          const stillBounded = nextStart > 0 || prev.endIndex !== null;
          const nextStartEntry = stillBounded ? latestEntries[nextStart] : undefined;
          return {
            ...prev,
            startIndex: nextStart,
            startEntryId: nextStartEntry !== undefined ? entryIdentity(nextStartEntry) : null,
            savedAnchorKey: stillBounded ? prev.savedAnchorKey : null,
          };
        }
        if (prev.endIndex !== null) {
          const nextEnd = prev.endIndex + TAIL_HYDRATION_BATCH_SIZE;
          const resolvedEnd = nextEnd >= totalLen ? null : nextEnd;
          return {
            ...prev,
            endIndex: resolvedEnd,
            startEntryId: resolvedEnd !== null ? prev.startEntryId : null,
            savedAnchorKey: resolvedEnd !== null ? prev.savedAnchorKey : null,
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
    entries.length,
    cancelScheduledFrame,
    hydrationPriorityRef,
  ]);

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

  const visibleEntries = useMemo(() => {
    if (effectiveStartIndex === 0 && effectiveEndIndex === null) return entries;
    return effectiveEndIndex === null
      ? entries.slice(effectiveStartIndex)
      : entries.slice(effectiveStartIndex, effectiveEndIndex);
  }, [entries, effectiveStartIndex, effectiveEndIndex]);

  return {
    visibleEntries,
    tailStartIndex: effectiveStartIndex,
    tailEndIndex: effectiveEndIndex,
    tailHydrating,
    flushTailHydration,
  };
}
