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
  readonly revealResponseAnnotation: (annotation: DraftResponseAnnotation) => void;
  readonly loadEarlier: ChatNavigation["loadEarlier"];
  readonly returnToBottom: () => void;
  /** Re-align to the tail floor when a layout transition clamps `scrollTop` during tail-follow. */
  readonly reconcileTail: () => void;
  /** Shift scroll attribution baseline after programmatic virtualization scroll compensation. */
  readonly adjustBaseline: (delta: number) => void;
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
  const { reading, state } = useChatReading(viewport, chatScroll, loadedTurns.at(-1)?.turn ?? null);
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
    headPrepended: boolean;
  }>({
    input,
    applied: null,
    opened: false,
    headPrepended: false,
  });

  const processContent = useCallback(() => {
    const current = content.current.input;
    const previous = content.current.applied;
    const headPrepended = content.current.headPrepended;
    content.current.headPrepended = false;
    const ownInput =
      (current.lastIsUser && current.lastKey !== previous?.lastKey) ||
      (current.steeringId !== null &&
        current.steeringId !== previous?.steeringId &&
        current.steeringId !== previous?.submissionId) ||
      (current.submissionId !== null &&
        current.submissionId !== previous?.submissionId &&
        current.submissionId !== previous?.steeringId);
    if (!ownInput && content.current.opened && navigation.commitPendingPrepend(headPrepended)) {
      if (!reading.pending) {
        content.current.applied = current;
        navigation.reconcile();
      }
      return;
    }
    if (reading.pending && !ownInput) return;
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
    if (navigation.contentCommitted()) {
      navigation.reconcile();
      return;
    }
    const tipChanged =
      previous === null ||
      current.displayReady !== previous.displayReady ||
      current.firstSeq !== previous.firstSeq ||
      current.lastKey !== previous.lastKey ||
      current.order.length !== previous.order.length ||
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
      if (olderFrame !== null || !content.current.opened || !content.current.input.historyReady)
        return;
      olderFrame = requestAnimationFrame(() => {
        olderFrame = null;
        if (content.current.opened && content.current.input.historyReady)
          navigation.autoLoadEarlier();
      });
    };
    const disconnectViewport = viewport.connect({
      scroll: (scroll) => {
        reading.onScroll(scroll);
        if (scroll.movedByReader && scroll.towardStart) queueOlder();
      },
      olderIntent: queueOlder,
      scrollEnd: () => {
        reading.onScrollEnd();
        navigation.readerSettled();
      },
      interact: () => {
        navigation.onReaderInteract();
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

  if (viewport.hasPrependAnchor) viewport.refreshPrependAnchor();

  useLayoutEffect(() => {
    const previous = content.current.input;
    content.current.headPrepended =
      previous.firstSeq !== null && firstSeq !== null && firstSeq < previous.firstSeq;
    content.current.input = {
      displayReady,
      order,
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
    const layoutChanged = previous.order !== order || previous.displayReady !== displayReady;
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
    lastKey,
    lastIsUser,
    steeringId,
    submissionId,
    running,
    loadedTurns,
    chatScroll,
  ]);

  const returnToBottom = useCallback(() => {
    navigation.cancel();
    reading.followTail();
  }, [navigation, reading]);
  const reconcileTail = useCallback(() => {
    if (reading.followingTail && !reading.pending) reading.followTail();
  }, [reading]);
  const adjustBaseline = useCallback(
    (delta: number) => {
      viewport.shiftObservation(delta);
    },
    [viewport],
  );
  const revealResponseAnnotation = useCallback(
    (annotation: DraftResponseAnnotation): void => {
      navigation.cancel();
      const landing = viewport.scrollToResponseAnnotation(annotation);
      if (landing === null) return;
      reading.acceptNavigation(landing);
      if (content.current.input.loadingOlder) viewport.beginPreserving(landing.position);
    },
    [navigation, reading, viewport],
  );

  return {
    listRef,
    columnRef,
    ...state,
    busyTurn,
    navigateToTurn: navigation.navigateToTurn,
    revealResponseAnnotation,
    loadEarlier: navigation.loadEarlier,
    returnToBottom,
    reconcileTail,
    adjustBaseline,
  };
}
