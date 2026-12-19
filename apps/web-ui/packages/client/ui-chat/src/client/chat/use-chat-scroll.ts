/** Composes viewport operations, reading policy, and history navigation for Chat. */
import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type MutableRefObject,
  type RefObject,
} from "react";
import type { DraftResponseAnnotation } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatSnapshot } from "../contract/snapshot.ts";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import {
  useChatNavigation,
  type ChatNavigation,
  type ChatNavigationInput,
} from "./use-chat-navigation.ts";
import {
  useChatReading,
  type BoundedRestoreMode,
  type ChatReadingState,
} from "./use-chat-reading.ts";
import { syncFirstVisibleColumnChild, useChatViewport } from "./use-chat-viewport.ts";

/** Maximum pre-submit distance from the floor that still triggers auto-follow on active idle send. */
export const OWN_INPUT_FOLLOW_THRESHOLD_PX = 300;

interface ScrollBaselineMetrics {
  readonly top: number;
  readonly floor: number;
  readonly height: number;
}

/**
 * Resolve pre-submit distance from the floor using the last settled layout baseline
 * so a newly mounted tall user bubble cannot inflate the measured distance.
 */
export function computePreSubmitDistanceFromBottom(
  baseline: ScrollBaselineMetrics | null,
  current: ScrollBaselineMetrics | null,
): number | null {
  if (current === null) {
    return baseline === null ? null : Math.max(0, baseline.floor - baseline.top);
  }
  if (baseline === null) {
    return Math.max(0, current.floor - current.top);
  }
  const clampedByFloorShrink = current.floor < baseline.top && current.top <= current.floor + 0.5;
  if (clampedByFloorShrink) {
    return Math.max(0, baseline.floor - baseline.top);
  }
  return Math.max(0, baseline.floor - current.top);
}

/** Committed content and Session operations used to reconcile scroll ownership. */
export interface ChatScrollInput extends ChatNavigationInput {
  readonly chatScroll: ChatViewSlotProps["chatScroll"];
  /** Cached or confirmed content can initialize the reading viewport. */
  readonly displayReady: boolean;
  readonly order: readonly string[];
  readonly renderedCount?: number | undefined;
  readonly tailStartIndex?: number | undefined;
  readonly tailEndIndex?: number | null | undefined;
  readonly tailHydrating?: boolean | undefined;
  readonly onFlushTailHydration?: (() => void) | undefined;
  readonly beforeTailPrependRef?: MutableRefObject<(() => void) | undefined> | undefined;
  readonly hydrationPriorityRef?: MutableRefObject<BoundedRestoreMode> | undefined;
  readonly lastKey: string | null;
  readonly lastIsUser: boolean;
  readonly steeringId: string | null;
  readonly submissionId: string | null;
  readonly running: boolean;
  readonly loadedTurns: ReturnType<ChatSnapshot["navigation"]["items"]>;
}

interface ChatScrollState extends ChatReadingState {
  readonly listRef: RefObject<HTMLDivElement>;
  readonly columnRef: RefObject<HTMLDivElement>;
  readonly registerWideTable: (element: HTMLElement) => () => void;
  readonly busyTurn: number | null;
  readonly navigateToTurn: ChatNavigation["navigateToTurn"];
  readonly revealResponseAnnotation: (annotation: DraftResponseAnnotation) => boolean;
  readonly loadEarlier: ChatNavigation["loadEarlier"];
  readonly returnToBottom: () => void;
}

/**
 * Coordinate scroll policy after Chat content commits.
 * New submitted input supersedes pending reader sampling.
 * @param input - current Chat content, scroll memory, and history operations.
 * @returns element refs, visible reading state, and navigation callbacks.
 */
export function useChatScroll(input: ChatScrollInput): ChatScrollState {
  const {
    displayReady,
    historyReady,
    order,
    renderedCount,
    tailStartIndex,
    tailEndIndex = null,
    tailHydrating = false,
    onFlushTailHydration,
    beforeTailPrependRef,
    hydrationPriorityRef,
    firstSeq,
    lastKey,
    lastIsUser,
    steeringId,
    submissionId,
    running,
    loadedTurns,
    chatScroll,
    hasMore,
    loadingOlder,
    olderFailed,
    loadOlder,
    loadThrough,
  } = input;
  const { viewport, listRef, columnRef } = useChatViewport();
  const tailBounded = tailEndIndex !== null;
  const { reading, state } = useChatReading(
    viewport,
    chatScroll,
    loadedTurns.at(-1)?.turn ?? null,
    displayReady,
    tailBounded,
    tailHydrating,
  );
  const tailPrependPreservingRef = useRef(false);
  const baselineMetricsRef = useRef<ScrollBaselineMetrics | null>(null);
  const suppressedSubmissionIdRef = useRef<string | null>(null);
  const recordBaseline = useCallback(
    (metrics?: ScrollBaselineMetrics | null): void => {
      const next = metrics !== undefined ? metrics : (viewport.readScroll()?.metrics ?? null);
      if (next !== null && next.height > 0) {
        baselineMetricsRef.current = next;
      }
    },
    [viewport],
  );
  const navigationInput = useMemo(
    () => ({
      historyReady,
      firstSeq,
      loadingOlder,
      olderFailed,
      hasMore,
      loadOlder,
      loadThrough,
    }),
    [historyReady, firstSeq, loadingOlder, olderFailed, hasMore, loadOlder, loadThrough],
  );
  const { navigation, busyTurn } = useChatNavigation(viewport, reading, navigationInput);
  const content = useRef<{
    input: ChatScrollInput;
    applied: ChatScrollInput | null;
    opened: boolean;
  }>({
    input,
    applied: null,
    opened: false,
  });

  const processContent = useCallback(() => {
    const current = content.current.input;
    const previous = content.current.applied;
    const newSubmission =
      current.submissionId !== null &&
      current.submissionId !== previous?.submissionId &&
      current.submissionId !== previous?.steeringId;
    const activeIdleSubmission =
      newSubmission &&
      !current.running &&
      current.submissionId !== suppressedSubmissionIdRef.current;
    const currentMetrics =
      activeIdleSubmission || reading.pending ? (viewport.readScroll()?.metrics ?? null) : null;
    const preSubmitDistance = activeIdleSubmission
      ? computePreSubmitDistanceFromBottom(baselineMetricsRef.current, currentMetrics)
      : null;
    const shouldFollowOwnInput =
      activeIdleSubmission &&
      current.tailEndIndex === null &&
      ((reading.followingTail && !reading.pending) ||
        (preSubmitDistance !== null && preSubmitDistance <= OWN_INPUT_FOLLOW_THRESHOLD_PX));
    if (activeIdleSubmission && !shouldFollowOwnInput) {
      suppressedSubmissionIdRef.current = current.submissionId;
    }
    const historyPrepended =
      previous !== null &&
      current.firstSeq !== null &&
      previous.firstSeq !== null &&
      current.firstSeq < previous.firstSeq;
    const tailBatchPrepended =
      previous !== null &&
      current.tailStartIndex !== undefined &&
      previous.tailStartIndex !== undefined &&
      current.tailStartIndex < previous.tailStartIndex &&
      current.firstSeq === previous.firstSeq;
    const tailBatchAppended =
      previous !== null &&
      previous.tailEndIndex !== null &&
      previous.tailEndIndex !== undefined &&
      current.firstSeq === previous.firstSeq &&
      (current.tailEndIndex === null ||
        (current.tailEndIndex !== undefined && current.tailEndIndex > previous.tailEndIndex));
    const syncHydrationPriority = (): void => {
      if (current.hydrationPriorityRef !== undefined) {
        current.hydrationPriorityRef.current = reading.pendingRestoreMode;
      }
    };
    if (reading.pending && !shouldFollowOwnInput && !historyPrepended && !tailBatchPrepended) {
      if (!activeIdleSubmission) recordBaseline(currentMetrics);
      return;
    }
    content.current.applied = current;
    if (current.displayReady && !content.current.opened) {
      content.current.opened = true;
      navigation.reset();
      const landing = reading.restore();
      syncHydrationPriority();
      recordBaseline(landing?.metrics ?? null);
      return;
    }
    if (shouldFollowOwnInput) {
      navigation.cancel();
      const landing = reading.followTail();
      syncHydrationPriority();
      recordBaseline(landing?.metrics ?? null);
      return;
    }
    if (
      (reading.pendingRestoreMode === "all" && !current.tailHydrating) ||
      (reading.pendingRestoreMode === "end" && (tailBatchAppended || current.tailEndIndex === null))
    ) {
      if ((tailPrependPreservingRef.current || historyPrepended) && !current.loadingOlder) {
        tailPrependPreservingRef.current = false;
        viewport.stopPreserving();
      }
      const landing = reading.restore();
      syncHydrationPriority();
      navigation.reconcile();
      recordBaseline(landing?.metrics ?? null);
      return;
    }
    if (tailBatchPrepended && reading.followingTail && !viewport.preserving) {
      const landing = reading.followTail();
      syncHydrationPriority();
      recordBaseline(landing?.metrics ?? null);
      return;
    }
    if (navigation.contentCommitted(historyPrepended || tailBatchPrepended)) {
      if (tailBatchPrepended && tailPrependPreservingRef.current && !current.loadingOlder) {
        tailPrependPreservingRef.current = false;
        viewport.stopPreserving();
      }
      navigation.reconcile();
      recordBaseline();
      return;
    }
    if (tailBatchPrepended && tailPrependPreservingRef.current && !current.loadingOlder) {
      tailPrependPreservingRef.current = false;
      viewport.stopPreserving();
    }
    if (tailBatchAppended && !historyPrepended && !tailBatchPrepended) {
      navigation.reconcile();
      recordBaseline();
      return;
    }
    const tipChanged =
      previous === null ||
      current.displayReady !== previous.displayReady ||
      current.firstSeq !== previous.firstSeq ||
      current.lastKey !== previous.lastKey ||
      current.order.length !== previous.order.length ||
      tailBatchPrepended ||
      current.running !== previous.running ||
      current.steeringId !== previous.steeringId ||
      current.submissionId !== previous.submissionId;
    if (tipChanged && reading.followingTail && current.tailEndIndex === null) {
      navigation.cancel();
      const landing = reading.followTail();
      recordBaseline(landing?.metrics ?? null);
    } else {
      navigation.reconcile();
      recordBaseline();
    }
  }, [reading, navigation, viewport, recordBaseline]);

  useLayoutEffect(() => {
    if (beforeTailPrependRef === undefined) return;
    const handler = (): void => {
      if (!reading.followingTail && !viewport.preserving) {
        viewport.beginPreserving();
        tailPrependPreservingRef.current = true;
      }
    };
    beforeTailPrependRef.current = handler;
    return () => {
      if (beforeTailPrependRef.current === handler) {
        beforeTailPrependRef.current = undefined;
      }
    };
  }, [beforeTailPrependRef, reading, viewport]);

  useLayoutEffect(() => {
    let olderFrame: number | null = null;
    const queueOlder = (): void => {
      if (
        olderFrame !== null ||
        !content.current.opened ||
        !content.current.input.historyReady ||
        content.current.input.tailHydrating === true
      )
        return;
      olderFrame = requestAnimationFrame(() => {
        olderFrame = null;
        if (
          content.current.opened &&
          content.current.input.historyReady &&
          content.current.input.tailHydrating !== true
        )
          navigation.autoLoadEarlier();
      });
    };
    const flushHydration = (pauseFollow: boolean): boolean => {
      if (content.current.input.tailHydrating !== true) return false;
      const startedPreserving = !viewport.preserving;
      if (startedPreserving) {
        viewport.beginPreserving();
        tailPrependPreservingRef.current = true;
      }
      if (pauseFollow) reading.pauseFollowing();
      content.current.input.onFlushTailHydration?.();
      if (
        startedPreserving &&
        tailPrependPreservingRef.current &&
        !content.current.input.loadingOlder
      ) {
        tailPrependPreservingRef.current = false;
        viewport.stopPreserving();
      }
      return true;
    };
    const disconnectViewport = viewport.connect({
      scroll: (scroll) => {
        if (!content.current.opened) return;
        recordBaseline(scroll.metrics);
        reading.onScroll(scroll);
        if (content.current.input.hydrationPriorityRef !== undefined) {
          content.current.input.hydrationPriorityRef.current = reading.pendingRestoreMode;
        }
        if (scroll.movedByReader) {
          if (scroll.towardStart && reading.followingTail) {
            if (flushHydration(true)) return;
          } else if (content.current.input.tailHydrating === true) {
            const approachingHiddenTop =
              (content.current.input.tailStartIndex ?? 0) > 0 &&
              scroll.towardStart &&
              scroll.metrics.top < 600;
            const approachingHiddenBottom =
              content.current.input.tailEndIndex !== null &&
              content.current.input.tailEndIndex !== undefined &&
              !scroll.towardStart &&
              scroll.metrics.floor - scroll.metrics.top < 600;
            if (approachingHiddenTop || approachingHiddenBottom) {
              if (flushHydration(false)) return;
            }
          }
          if (scroll.towardStart) {
            queueOlder();
          }
        }
      },
      olderIntent: () => {
        if (!content.current.opened) return;
        if (content.current.input.tailHydrating === true) {
          if (reading.followingTail) {
            if (flushHydration(true)) return;
          } else if ((content.current.input.tailStartIndex ?? 0) > 0) {
            const currentScroll = viewport.readScroll();
            if (currentScroll === null || currentScroll.metrics.top < 600) {
              if (flushHydration(false)) return;
            }
          }
        }
        queueOlder();
      },
      scrollEnd: () => {
        if (!content.current.opened) return;
        reading.onScrollEnd();
        navigation.readerSettled();
        recordBaseline();
      },
      interact: () => {
        navigation.cancel();
      },
      resize: (widthChanged) => {
        if (!content.current.opened) return;
        if (!navigation.contentCommitted()) reading.onResize(widthChanged);
        navigation.reconcile();
        recordBaseline();
      },
      beforeDetach: () => {
        if (content.current.opened) reading.flushForDetach();
      },
      tailSettled: (metrics) => {
        if (!content.current.opened) return;
        reading.adoptTailFloor(metrics.floor);
        recordBaseline(metrics);
      },
    });
    const disconnectReading = reading.connect((sample) => {
      navigation.readerSampled(sample);
      processContent();
    });
    return () => {
      if (olderFrame !== null) cancelAnimationFrame(olderFrame);
      if (tailPrependPreservingRef.current) {
        tailPrependPreservingRef.current = false;
        viewport.stopPreserving();
      }
      disconnectViewport();
      disconnectReading();
      baselineMetricsRef.current = null;
      suppressedSubmissionIdRef.current = null;
      content.current.opened = false;
      content.current.applied = null;
    };
  }, [viewport, reading, navigation, processContent, recordBaseline]);

  useLayoutEffect(() => {
    const previous = content.current.input;
    content.current.input = {
      displayReady,
      order,
      renderedCount,
      tailStartIndex,
      tailEndIndex,
      tailHydrating,
      onFlushTailHydration,
      beforeTailPrependRef,
      hydrationPriorityRef,
      lastKey,
      lastIsUser,
      steeringId,
      submissionId,
      running,
      loadedTurns,
      chatScroll,
      ...navigationInput,
    };
    viewport.updateTurns(loadedTurns);
    const layoutChanged =
      previous.order !== order ||
      previous.renderedCount !== renderedCount ||
      previous.tailStartIndex !== tailStartIndex ||
      previous.tailEndIndex !== tailEndIndex ||
      previous.displayReady !== displayReady;
    if (layoutChanged) {
      viewport.invalidate();
      syncFirstVisibleColumnChild(columnRef.current);
    }
    processContent();
    if (layoutChanged) reading.refreshActiveTurn();
  }, [
    viewport,
    reading,
    processContent,
    navigationInput,
    displayReady,
    order,
    renderedCount,
    tailStartIndex,
    tailEndIndex,
    tailHydrating,
    onFlushTailHydration,
    beforeTailPrependRef,
    hydrationPriorityRef,
    lastKey,
    lastIsUser,
    steeringId,
    submissionId,
    running,
    loadedTurns,
    chatScroll,
  ]);

  const navigateToTurn = useCallback<ChatNavigation["navigateToTurn"]>(
    (item) => {
      if (content.current.input.tailHydrating === true) {
        content.current.input.onFlushTailHydration?.();
      }
      navigation.navigateToTurn(item);
      recordBaseline();
    },
    [navigation, recordBaseline],
  );

  const returnToBottom = useCallback(() => {
    if (content.current.input.tailHydrating === true) {
      content.current.input.onFlushTailHydration?.();
    }
    navigation.cancel();
    reading.followTail();
    recordBaseline();
  }, [navigation, reading, recordBaseline]);
  const loadEarlier = useCallback(() => {
    if (content.current.input.tailHydrating === true) {
      const startedPreserving = !viewport.preserving;
      if (startedPreserving) {
        viewport.beginPreserving();
        tailPrependPreservingRef.current = true;
      }
      content.current.input.onFlushTailHydration?.();
      if (
        startedPreserving &&
        tailPrependPreservingRef.current &&
        !content.current.input.loadingOlder
      ) {
        tailPrependPreservingRef.current = false;
        viewport.stopPreserving();
      }
    }
    navigation.loadEarlier();
  }, [navigation, viewport]);
  const revealResponseAnnotation = useCallback(
    (annotation: DraftResponseAnnotation): boolean => {
      if (content.current.input.tailHydrating === true) {
        content.current.input.onFlushTailHydration?.();
      }
      navigation.cancel();
      const landing = viewport.scrollToResponseAnnotation(annotation);
      if (landing === null) return false;
      reading.acceptNavigation(landing);
      if (content.current.input.loadingOlder) viewport.beginPreserving(landing.position);
      recordBaseline(landing.metrics);
      return true;
    },
    [navigation, reading, viewport, recordBaseline],
  );

  return {
    listRef,
    columnRef,
    registerWideTable: viewport.registerWideTable,
    ...state,
    busyTurn,
    navigateToTurn,
    revealResponseAnnotation,
    loadEarlier,
    returnToBottom,
  };
}
