import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { syncFirstVisibleColumnChild } from "./use-chat-viewport.ts";

export const SEARCHABLE_HYDRATION_DELAY_MS = 150;
/**
 * Small per-idle batch cap: React 18 auto-batches synchronous `setHydrated(true)`
 * calls inside one idle callback before DOM commit, so `deadline.timeRemaining()`
 * cannot measure the upcoming commit cost; keeping each wave tiny prevents
 * post-switch jank spikes on long tool-heavy transcripts.
 */
export const SEARCHABLE_HYDRATION_CHUNK_SIZE = 2;
const IDLE_SLICE_MIN_REMAINING_MS = 4;
const IDLE_CALLBACK_TIMEOUT_MS = 500;

let searchableHiddenOverride: boolean | undefined;

function detectSearchableHiddenSupport(): boolean {
  if (typeof document === "undefined") return false;
  if (document.body !== null) return "onbeforematch" in document.body;
  return document.documentElement !== null && "onbeforematch" in document.documentElement;
}

/**
 * Override `isSearchableHiddenSupported()` in unit tests; pass `undefined` to restore DOM capability detection.
 */
export function setSearchableHiddenSupportedForTest(supported: boolean | undefined): void {
  searchableHiddenOverride = supported;
}

/**
 * Check whether the host engine supports `hidden="until-found"` and `beforematch` reveal.
 */
export function isSearchableHiddenSupported(): boolean {
  if (searchableHiddenOverride !== undefined) return searchableHiddenOverride;
  return detectSearchableHiddenSupport();
}

interface SearchableHydrationCoordinator {
  enqueue(hydrate: () => void): () => void;
  flushAllSynchronously(): void;
  readonly isFlushingSynchronously: boolean;
}

const hydrationCoordinators = new WeakMap<Document, SearchableHydrationCoordinator>();
let activeSynchronousFlushDepth = 0;

function coordinatorForDocument(doc: Document): SearchableHydrationCoordinator {
  const existing = hydrationCoordinators.get(doc);
  if (existing !== undefined) return existing;

  const pending = new Set<() => void>();
  const win = doc.defaultView;
  let delayTimer: ReturnType<typeof setTimeout> | null = null;
  let idleHandle: number | null = null;
  let idleUsesTimeout = false;
  let waveActive = false;
  let waveResetTimer: ReturnType<typeof setTimeout> | null = null;
  let keydownAttached = false;
  let flushingDepth = 0;

  const clearWaveResetTimer = (): void => {
    if (waveResetTimer !== null) {
      clearTimeout(waveResetTimer);
      waveResetTimer = null;
    }
  };

  const clearScheduledSlice = (): void => {
    if (delayTimer !== null) {
      clearTimeout(delayTimer);
      delayTimer = null;
    }
    if (idleHandle !== null) {
      if (idleUsesTimeout) {
        clearTimeout(idleHandle);
      } else if (win && typeof win.cancelIdleCallback === "function") {
        win.cancelIdleCallback(idleHandle);
      }
      idleHandle = null;
      idleUsesTimeout = false;
    }
  };

  const clearTimers = (): void => {
    clearScheduledSlice();
    clearWaveResetTimer();
    waveActive = false;
  };

  const detachKeydownIfEmpty = (): void => {
    if (pending.size > 0 || !keydownAttached || !win) return;
    win.removeEventListener("keydown", onKeyDown, true);
    keydownAttached = false;
  };

  const scheduleWaveReset = (): void => {
    clearWaveResetTimer();
    waveResetTimer = setTimeout(() => {
      waveResetTimer = null;
      waveActive = false;
      detachKeydownIfEmpty();
    }, 24);
  };

  const scheduleNextChunk = (): void => {
    if (pending.size === 0 || delayTimer !== null || idleHandle !== null) return;
    const runChunk = (deadline?: IdleDeadline): void => {
      idleHandle = null;
      idleUsesTimeout = false;
      let processed = 0;
      for (const hydrate of pending) {
        pending.delete(hydrate);
        hydrate();
        processed += 1;
        if (processed >= SEARCHABLE_HYDRATION_CHUNK_SIZE) break;
        if (deadline !== undefined && deadline.timeRemaining() < IDLE_SLICE_MIN_REMAINING_MS) {
          break;
        }
      }
      if (pending.size > 0) {
        scheduleNextChunk();
      } else {
        scheduleWaveReset();
      }
    };
    if (win && typeof win.requestIdleCallback === "function") {
      idleUsesTimeout = false;
      idleHandle = win.requestIdleCallback(runChunk, { timeout: IDLE_CALLBACK_TIMEOUT_MS });
    } else {
      idleUsesTimeout = true;
      idleHandle = setTimeout(() => runChunk(), 16) as unknown as number;
    }
  };

  const flushAllSynchronously = (): void => {
    clearTimers();
    if (pending.size === 0) {
      detachKeydownIfEmpty();
      return;
    }
    flushingDepth += 1;
    activeSynchronousFlushDepth += 1;
    try {
      // Drain in a loop in case hydrating outer hidden groups synchronously
      // registers nested hidden seats in the same flush.
      while (pending.size > 0) {
        const batch = [...pending];
        pending.clear();
        flushSync(() => {
          for (const hydrate of batch) hydrate();
        });
      }
    } finally {
      flushingDepth -= 1;
      activeSynchronousFlushDepth -= 1;
      detachKeydownIfEmpty();
    }
  };

  function onKeyDown(event: KeyboardEvent): void {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "f") {
      flushAllSynchronously();
    }
  }

  const coordinator: SearchableHydrationCoordinator = {
    get isFlushingSynchronously() {
      return flushingDepth > 0;
    },
    enqueue(hydrate) {
      clearWaveResetTimer();
      pending.add(hydrate);
      if (!keydownAttached && win) {
        win.addEventListener("keydown", onKeyDown, true);
        keydownAttached = true;
      }
      if (waveActive) {
        scheduleNextChunk();
      } else if (delayTimer === null && idleHandle === null) {
        delayTimer = setTimeout(() => {
          delayTimer = null;
          waveActive = true;
          scheduleNextChunk();
        }, SEARCHABLE_HYDRATION_DELAY_MS);
      }
      return () => {
        pending.delete(hydrate);
        if (pending.size === 0) {
          clearScheduledSlice();
          if (waveActive) {
            scheduleWaveReset();
          } else {
            detachKeydownIfEmpty();
          }
        }
      };
    },
    flushAllSynchronously,
  };

  hydrationCoordinators.set(doc, coordinator);
  return coordinator;
}

/**
 * Run a synchronous mount step (such as flushing tail-first hydration on `Cmd/Ctrl+F`)
 * while forcing newly mounted searchable-hidden subtrees to hydrate immediately,
 * then drain any remaining queued searchable seats in the document.
 */
export function runWithSynchronousSearchableFlush(doc: Document | null, fn: () => void): void {
  activeSynchronousFlushDepth += 1;
  try {
    fn();
    if (doc !== null) {
      hydrationCoordinators.get(doc)?.flushAllSynchronously();
    }
  } finally {
    activeSynchronousFlushDepth -= 1;
  }
}

/**
 * Defer mounting collapsed `hidden="until-found"` subtrees on Frame 1 in Chromium
 * so initial session switch skips off-path hidden DOM, then hydrate in idle chunks
 * after ~150ms or synchronously on `Cmd/Ctrl+F` / expansion.
 */
export function useDeferredSearchableMount(
  hidden: boolean,
  hostRef?: RefObject<HTMLElement | null>,
  immediateFromParent = false,
): boolean {
  const supported = isSearchableHiddenSupported();
  const immediate = immediateFromParent || activeSynchronousFlushDepth > 0;
  const [hydrated, setHydrated] = useState(() => !hidden || immediate);
  if ((!hidden || immediate) && !hydrated) {
    setHydrated(true);
  }
  useEffect(() => {
    if (!supported || !hidden || hydrated || immediate) return;
    const doc =
      hostRef?.current?.ownerDocument ?? (typeof document !== "undefined" ? document : null);
    if (doc === null) return;
    const coordinator = coordinatorForDocument(doc);
    if (coordinator.isFlushingSynchronously) {
      setHydrated(true);
      return;
    }
    return coordinator.enqueue(() => {
      setHydrated(true);
    });
  }, [hidden, hostRef, hydrated, supported]);
  return supported && (hydrated || immediate);
}

/**
 * Apply searchable hidden state without unmounting a stable subtree.
 * @param hidden - whether the subtree is currently hidden.
 * @param reveal - callback for browser find's `beforematch` reveal.
 * @returns ref for the stable subtree root.
 */
export function useSearchableHidden(
  hidden: boolean,
  reveal: () => void,
): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null) return;
    if (hidden && element.contains(element.ownerDocument.activeElement)) {
      reveal();
      return;
    }
    if (hidden) element.setAttribute("hidden", "until-found");
    else element.removeAttribute("hidden");
    if (element.parentElement?.hasAttribute("data-chat-flow")) {
      syncFirstVisibleColumnChild(element.parentElement);
    }
  }, [hidden, reveal]);
  useEffect(() => {
    const element = ref.current;
    if (element === null) return;
    element.addEventListener("beforematch", reveal);
    return () => {
      element.removeEventListener("beforematch", reveal);
    };
  }, [reveal]);
  return ref;
}
