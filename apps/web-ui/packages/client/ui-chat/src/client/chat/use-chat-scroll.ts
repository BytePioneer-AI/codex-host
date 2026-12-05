/** Composes viewport operations, reading policy, and history navigation for Chat. */
import { useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import type { DraftResponseAnnotation } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatSnapshot } from "../contract/snapshot.ts";
import type { ChatViewSlotProps } from "../contract/slots.ts";
import {
  useChatNavigation,
  type ChatNavigation,
  type ChatNavigationInput,
} from "./use-chat-navigation.ts";
import { useChatReading, type ChatReadingState } from "./use-chat-reading.ts";
import { useChatViewport } from "./use-chat-viewport.ts";

/** Committed content and Session operations used to reconcile scroll ownership. */
export interface ChatScrollInput extends ChatNavigationInput {
  readonly chatScroll: ChatViewSlotProps["chatScroll"];
  /** Cached or confirmed content can initialize the reading viewport. */
  readonly displayReady: boolean;
  readonly order: readonly string[];
  readonly renderedCount?: number | undefined;
  readonly tailStartIndex?: number | undefined;
  readonly tailHydrating?: boolean | undefined;
  readonly onFlushTailHydration?: (() => void) | undefined;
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
    tailHydrating = false,
    onFlushTailHydration,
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
  const { reading, state } = useChatReading(
    viewport,
    chatScroll,
    loadedTurns.at(-1)?.turn ?? null,
    displayReady,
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
    const ownInput =
      (current.lastIsUser && current.lastKey !== previous?.lastKey) ||
      (current.steeringId !== null &&
        current.steeringId !== previous?.steeringId &&
        current.steeringId !== previous?.submissionId) ||
      (current.submissionId !== null &&
        current.submissionId !== previous?.submissionId &&
        current.submissionId !== previous?.steeringId);
    const historyPrepended =
      previous !== null &&
      current.firstSeq !== null &&
      previous.firstSeq !== null &&
      current.firstSeq < previous.firstSeq;
    const currentRenderedCount = current.renderedCount ?? current.order.length;
    const previousRenderedCount =
      previous === null ? 0 : (previous.renderedCount ?? previous.order.length);
    const tailBatchPrepended =
      previous !== null &&
      ((current.tailStartIndex !== undefined &&
        previous.tailStartIndex !== undefined &&
        current.tailStartIndex < previous.tailStartIndex &&
        current.firstSeq === previous.firstSeq) ||
        (currentRenderedCount > previousRenderedCount && current.order === previous.order));
    if (reading.pending && !ownInput && !historyPrepended && !tailBatchPrepended) return;
    content.current.applied = current;
    if (current.displayReady && !content.current.opened) {
      content.current.opened = true;
      navigation.reset();
      reading.restore();
      return;
    }
    if (ownInput) {
      navigation.cancel();
      reading.followTail();
      return;
    }
    if (tailBatchPrepended && reading.followingTail && !viewport.preserving) {
      reading.followTail();
      return;
    }
    if (navigation.contentCommitted(historyPrepended || tailBatchPrepended)) {
      navigation.reconcile();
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
    if (tipChanged && reading.followingTail) {
      navigation.cancel();
      reading.followTail();
    } else navigation.reconcile();
  }, [reading, navigation]);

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
    const flushHydrationOnUpwardReader = (): boolean => {
      if (content.current.input.tailHydrating !== true) return false;
      const startedPreserving = !viewport.preserving;
      if (startedPreserving) viewport.beginPreserving();
      reading.pauseFollowing();
      content.current.input.onFlushTailHydration?.();
      if (startedPreserving && !content.current.input.loadingOlder) {
        viewport.stopPreserving();
      }
      return true;
    };
    const disconnectViewport = viewport.connect({
      scroll: (scroll) => {
        reading.onScroll(scroll);
        if (scroll.movedByReader && scroll.towardStart) {
          if (flushHydrationOnUpwardReader()) return;
          queueOlder();
        }
      },
      olderIntent: () => {
        if (flushHydrationOnUpwardReader()) return;
        queueOlder();
      },
      scrollEnd: () => {
        reading.onScrollEnd();
        navigation.readerSettled();
      },
      interact: () => {
        navigation.cancel();
      },
      resize: () => {
        if (!navigation.contentCommitted()) reading.onResize();
        navigation.reconcile();
      },
    });
    const disconnectReading = reading.connect((sample) => {
      navigation.readerSampled(sample);
      processContent();
    });
    return () => {
      if (olderFrame !== null) cancelAnimationFrame(olderFrame);
      disconnectViewport();
      disconnectReading();
      content.current.opened = false;
      content.current.applied = null;
    };
  }, [viewport, reading, navigation, processContent]);

  useLayoutEffect(() => {
    const previous = content.current.input;
    content.current.input = {
      displayReady,
      order,
      renderedCount,
      tailStartIndex,
      tailHydrating,
      onFlushTailHydration,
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
      previous.displayReady !== displayReady;
    if (layoutChanged) viewport.invalidate();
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
    tailHydrating,
    onFlushTailHydration,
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
    },
    [navigation],
  );

  const returnToBottom = useCallback(() => {
    navigation.cancel();
    reading.followTail();
  }, [navigation, reading]);
  const revealResponseAnnotation = useCallback(
    (annotation: DraftResponseAnnotation): boolean => {
      navigation.cancel();
      const landing = viewport.scrollToResponseAnnotation(annotation);
      if (landing === null) return false;
      reading.acceptNavigation(landing);
      if (content.current.input.loadingOlder) viewport.beginPreserving(landing.position);
      return true;
    },
    [navigation, reading, viewport],
  );

  return {
    listRef,
    columnRef,
    ...state,
    busyTurn,
    navigateToTurn,
    revealResponseAnnotation,
    loadEarlier: navigation.loadEarlier,
    returnToBottom,
  };
}
