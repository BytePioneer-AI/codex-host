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
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import type {
  GroupKey,
  NodeReference,
  RenderEntry,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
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

export type ResolveGroupMembers = (groupKey: GroupKey) => readonly NodeReference[] | undefined;

function entryTurn(entry: RenderEntry, nodeStore: ChatNodeStore): number | undefined {
  if (entry.kind !== "node") return undefined;
  const location = nodeStore.get(entry.key)?.location;
  return location?.kind === "turn" || location?.kind === "step" ? location.turn.turn : undefined;
}

function nodeAnchorKey(key: string, groupPart?: string): string {
  return groupPart === undefined || groupPart === "response"
    ? key
    : JSON.stringify([key, groupPart]);
}

function matchesNodeAnchor(entry: NodeReference, anchorKey: string): boolean {
  return entry.key === anchorKey || nodeAnchorKey(entry.key, entry.groupPart) === anchorKey;
}

/**
 * Locate the root entry index that owns a saved scroll `anchorKey`, including
 * both top-level node/group rows and expanded members inside a process group.
 */
export function findSavedAnchorIndex(
  entries: readonly RenderEntry[],
  anchorKey: string,
  resolveGroupMembers?: ResolveGroupMembers,
): number {
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]!;
    if (entry.kind === "node") {
      if (matchesNodeAnchor(entry, anchorKey)) return index;
      continue;
    }
    if (`group:${entry.key}` === anchorKey || entry.key === anchorKey) return index;
    const members = resolveGroupMembers?.(entry.key);
    if (members !== undefined && members.some((member) => matchesNodeAnchor(member, anchorKey))) {
      return index;
    }
  }
  return -1;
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
    readonly resolveGroupMembers?: ResolveGroupMembers | undefined;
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
  const anchorIndex = findSavedAnchorIndex(
    entries,
    options.savedScroll.anchorKey,
    options.resolveGroupMembers,
  );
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
  readonly resolveGroupMembers?: ResolveGroupMembers | undefined;
  readonly onBeforePrepend?: (() => void) | undefined;
  /** Release the lower tail bound immediately (e.g. when the user submits new input). */
  readonly releaseTailBound?: boolean | undefined;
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
}

export function useTailFirstHydration({
  sessionId,
  entries,
  nodeStore,
  chatScroll,
  viewRequest,
  resolveGroupMembers,
  onBeforePrepend,
  releaseTailBound = false,
}: TailFirstHydrationInput): TailFirstHydrationResult {
  const hasChatViewRequest = viewRequest?.view === "chat";
  const canUseRaf = typeof requestAnimationFrame === "function";
  const onBeforePrependRef = useRef(onBeforePrepend);
  onBeforePrependRef.current = onBeforePrepend;

  const computeForEntries = (): {
    readonly initialized: boolean;
    readonly startIndex: number;
    readonly endIndex: number | null;
  } => {
    if (entries.length === 0) {
      return { initialized: false, startIndex: 0, endIndex: null };
    }
    if (!canUseRaf) {
      return { initialized: true, startIndex: 0, endIndex: null };
    }
    const win = computeInitialHydrationWindow(entries, nodeStore, {
      savedScroll: chatScroll.read(),
      hasChatViewRequest,
      resolveGroupMembers,
    });
    return {
      initialized: true,
      startIndex: win.startIndex,
      endIndex: releaseTailBound ? null : win.endIndex,
    };
  };

  const [state, setState] = useState<SessionWindowState>(() => ({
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
  } else if (hasChatViewRequest && (state.startIndex > 0 || state.endIndex !== null)) {
    current = { ...state, startIndex: 0, endIndex: null };
    setState(current);
  } else if (releaseTailBound && state.endIndex !== null) {
    current = { ...state, endIndex: null };
    setState(current);
  }

  const effectiveStartIndex =
    hasChatViewRequest || current.startIndex <= 0
      ? 0
      : Math.min(current.startIndex, Math.max(0, entries.length - 1));
  const effectiveEndIndex =
    hasChatViewRequest ||
    releaseTailBound ||
    current.endIndex === null ||
    current.endIndex >= entries.length
      ? null
      : current.endIndex;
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
    const totalLen = entries.length;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      if (startIndexRef.current > 0) {
        onBeforePrependRef.current?.();
      }
      setState((prev) => {
        if (prev.startIndex > 0) {
          return {
            ...prev,
            startIndex: Math.max(0, prev.startIndex - TAIL_HYDRATION_BATCH_SIZE),
          };
        }
        if (prev.endIndex !== null) {
          const nextEnd = prev.endIndex + TAIL_HYDRATION_BATCH_SIZE;
          return {
            ...prev,
            endIndex: nextEnd >= totalLen ? null : nextEnd,
          };
        }
        return prev;
      });
    });
    return cancelScheduledFrame;
  }, [tailHydrating, effectiveStartIndex, effectiveEndIndex, entries.length, cancelScheduledFrame]);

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
